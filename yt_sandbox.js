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

        try {
            const sigFn = msg.sigCode ? compileTransform(msg.sigCode) : null;
            const nFn   = msg.nCode   ? compileTransform(msg.nCode)   : null;
            const items = Array.isArray(msg.items) ? msg.items : [];

            const results = items.map((item) => ({
                index: item.index,
                sig:   (item.s && sigFn) ? String(sigFn(item.s)) : (item.s || null),
                n:     (item.n && nFn)   ? String(nFn(item.n))   : (item.n || null)
            }));

            event.source.postMessage({ id: msg.id, ok: true, results }, event.origin);
        } catch (err) {
            event.source.postMessage({
                id:    msg.id,
                ok:    false,
                error: err && err.message ? err.message : String(err)
            }, event.origin);
        }
    });
})();
