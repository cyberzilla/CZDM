(function () {
    'use strict';

    const PREPROC_MAX = 3;
    const preprocessedCache = new Map();

    function evalWithEjs(msg) {
        const jscApi = (typeof jsc !== 'undefined' && jsc) || (typeof self !== 'undefined' && self.jsc);
        if (!jscApi || typeof jscApi.default !== 'function') {
            return { ok: false, error: 'EJS solver not loaded in sandbox' };
        }
        const items = Array.isArray(msg.items) ? msg.items : [];
        const sSet = new Set();
        const nSet = new Set();
        for (const item of items) {
            if (item && item.s) sSet.add(item.s);
            if (item && item.n) nSet.add(item.n);
        }
        const requests = [];
        if (sSet.size > 0) requests.push({ type: 'sig', challenges: Array.from(sSet) });
        if (nSet.size > 0) requests.push({ type: 'n', challenges: Array.from(nSet) });

        if (requests.length === 0) {
            return { ok: true, results: items.map(it => ({ index: it.index, sig: null, n: null, sigError: null, nError: null })) };
        }

        const cacheKey = msg.playerJsUrl || '';
        const cached = cacheKey ? preprocessedCache.get(cacheKey) : null;
        if (!cached && !msg.playerJs) {
            return { ok: false, error: 'Missing playerJs source for EJS solver' };
        }

        const input = cached
            ? { type: 'preprocessed', preprocessed_player: cached, requests }
            : { type: 'player', player: msg.playerJs, requests, output_preprocessed: !!cacheKey };

        const output = jscApi.default(input);
        if (!output || output.type === 'error') {
            return { ok: false, error: output?.error || 'EJS solver execution failed' };
        }
        if (cacheKey && output.preprocessed_player) {
            if (preprocessedCache.has(cacheKey)) preprocessedCache.delete(cacheKey);
            if (preprocessedCache.size >= PREPROC_MAX) {
                preprocessedCache.delete(preprocessedCache.keys().next().value);
            }
            preprocessedCache.set(cacheKey, output.preprocessed_player);
        }

        const sigMap = new Map();
        const nMap = new Map();
        let sigSolveErr = null;
        let nSolveErr = null;
        const responses = Array.isArray(output.responses) ? output.responses : [];
        for (let i = 0; i < requests.length; i++) {
            const reqType = requests[i].type;
            const resp = responses[i];
            if (!resp || resp.type !== 'result' || !resp.data) {
                const errStr = resp?.error || `EJS ${reqType} solver failed`;
                if (reqType === 'sig') sigSolveErr = errStr;
                else nSolveErr = errStr;
                continue;
            }
            const targetMap = reqType === 'sig' ? sigMap : nMap;
            for (const [k, v] of Object.entries(resp.data)) {
                targetMap.set(k, v);
            }
        }

        const results = items.map((item) => ({
            index:    item.index,
            sig:      item.s && sigMap.has(item.s) ? String(sigMap.get(item.s)) : (item.s ? null : null),
            n:        item.n && nMap.has(item.n) ? String(nMap.get(item.n)) : (item.n ? null : null),
            sigError: item.s ? (sigMap.has(item.s) ? null : (sigSolveErr || 'Unresolved sig')) : null,
            nError:   item.n ? (nMap.has(item.n) ? null : (nSolveErr || 'Unresolved n')) : null
        }));
        return { ok: true, results, sigCompileError: sigSolveErr, nCompileError: nSolveErr };
    }

    function compileTransform(code) {
        if (!code || typeof code !== 'string') return null;
        const trimmed = code.trim();
        if (/^(?:async\s+)?function\s*\(/.test(trimmed) || /^\(?[a-zA-Z_$][\w$]*\)?\s*=>/.test(trimmed)) {
            return new Function('return (' + trimmed + ');')();
        }
        return new Function(
            'input',
            trimmed + '\n'
            + 'if (typeof __sigFn === "function") return __sigFn(input);\n'
            + 'if (typeof __nFn === "function") return __nFn(input);\n'
            + 'if (typeof fn === "function") return fn(input);\n'
            + 'throw new Error("Transform entrypoint not found");'
        );
    }

    window.addEventListener('message', (event) => {
        if (event.source !== window.parent) return;
        if (!event.origin || !event.origin.startsWith('chrome-extension://')) return;

        const msg = event.data;
        if (!msg || msg.type !== 'eval_cipher') return;

        if (msg.useEjs) {
            try {
                const ejsRes = evalWithEjs(msg);
                event.source.postMessage({ id: msg.id, ...ejsRes }, event.origin);
            } catch (err) {
                event.source.postMessage({
                    id: msg.id,
                    ok: false,
                    error: err && err.message ? err.message : String(err)
                }, event.origin);
            }
            return;
        }

        let sigFn = null;
        let nFn   = null;
        let sigCompileError = null;
        let nCompileError   = null;

        if (msg.sigCode) {
            try { sigFn = compileTransform(msg.sigCode); }
            catch (err) { sigCompileError = err && err.message ? err.message : String(err); }
        }
        if (msg.nCode) {
            try { nFn = compileTransform(msg.nCode); }
            catch (err) { nCompileError = err && err.message ? err.message : String(err); }
        }

        const items = Array.isArray(msg.items) ? msg.items : [];
        const results = items.map((item) => {
            let sigVal = item.s || null;
            let sigError = sigCompileError || null;
            if (item.s && sigFn) {
                try { sigVal = String(sigFn(item.s)); }
                catch (err) { sigVal = null; sigError = err && err.message ? err.message : String(err); }
            }

            let nVal = item.n || null;
            let nError = nCompileError || null;
            if (item.n && nFn) {
                try { nVal = String(nFn(item.n)); }
                catch (err) { nVal = null; nError = err && err.message ? err.message : String(err); }
            }

            return {
                index: item.index,
                sig:   sigVal,
                n:     nVal,
                sigError,
                nError
            };
        });

        event.source.postMessage({
            id: msg.id,
            ok: true,
            results,
            sigCompileError,
            nCompileError
        }, event.origin);
    });

    if (window.parent && window.parent !== window && typeof window.parent.postMessage === 'function') {
        try { window.parent.postMessage({ type: 'yt_sandbox_ready' }, '*'); } catch (e) {}
    }
})();
