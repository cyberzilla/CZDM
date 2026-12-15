(function () {
    'use strict';

    let corePromise = null;
    const recentLogs = [];

    function pushLog(entry) {
        if (!entry || !entry.message) return;
        recentLogs.push(entry.message);
        if (recentLogs.length > 25) recentLogs.shift();
    }

    async function getFFmpegCore() {
        if (corePromise) return corePromise;
        corePromise = (async () => {
            if (typeof createFFmpegCore !== 'function') {
                importScripts('vendor/ffmpeg-core.js');
            }
            const core = await createFFmpegCore({
                locateFile: (filePath) => new URL('/vendor/' + filePath, self.location.origin).href
            });
            if (typeof core.setLogger === 'function') {
                core.setLogger(pushLog);
            }
            return core;
        })();
        return corePromise;
    }

    function safeUnlink(FS, filePath) {
        try { FS.unlink(filePath); } catch (e) {}
    }

    function safeExt(ext, fallback) {
        const cleaned = String(ext || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
        return cleaned || fallback;
    }

    self.onmessage = async (event) => {
        const msg = event.data;
        if (!msg || msg.action !== 'mux') return;

        const id = msg.id;
        const vExt = safeExt(msg.videoExt, 'mp4');
        const aExt = safeExt(msg.audioExt, 'm4a');
        const oExt = safeExt(msg.outputExt, 'mp4');
        const inV = `/in_v_${id}.${vExt}`;
        const inA = `/in_a_${id}.${aExt}`;
        const outFile = `/out_${id}.${oExt}`;

        let core = null;
        let failed = false;
        try {
            core = await getFFmpegCore();
            recentLogs.length = 0;

            const videoBytes = msg.videoData instanceof Uint8Array
                ? msg.videoData
                : new Uint8Array(msg.videoData);
            const audioBytes = msg.audioData instanceof Uint8Array
                ? msg.audioData
                : new Uint8Array(msg.audioData);

            core.FS.writeFile(inV, videoBytes);
            core.FS.writeFile(inA, audioBytes);

            if (typeof core.reset === 'function') core.reset();

            const args = ['-i', inV, '-i', inA, '-c', 'copy'];
            if (oExt === 'mp4') {
                args.push('-movflags', '+faststart');
            }
            args.push(outFile);

            const rc = core.exec(...args);
            if (typeof core.reset === 'function') core.reset();

            safeUnlink(core.FS, inV);
            safeUnlink(core.FS, inA);

            if (rc !== 0) {
                const tail = recentLogs.slice(-5).join(' | ');
                throw new Error(`FFmpeg exited with code ${rc}${tail ? ': ' + tail : ''}`);
            }

            const outRaw = core.FS.readFile(outFile);
            const outCopy = (outRaw.byteOffset === 0 && outRaw.byteLength === outRaw.buffer.byteLength)
                ? outRaw
                : outRaw.slice();

            self.postMessage({ id, ok: true, buffer: outCopy.buffer }, [outCopy.buffer]);
        } catch (err) {
            failed = true;
            corePromise = null;
            self.postMessage({
                id,
                ok:    false,
                error: err && err.message ? err.message : String(err)
            });
        } finally {
            if (core) {
                if (failed && typeof core.reset === 'function') {
                    try { core.reset(); } catch (e) {}
                }
                if (core.FS) {
                    safeUnlink(core.FS, inV);
                    safeUnlink(core.FS, inA);
                    safeUnlink(core.FS, outFile);
                }
            }
        }
    };
})();
