(function () {
    'use strict';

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
