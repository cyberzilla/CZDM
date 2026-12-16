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
            const wasmUrl = new URL('/vendor/ffmpeg-core.wasm', self.location.origin).href;
            const coreConfig = {
                // vendor/ffmpeg-core.js overrides Module.locateFile with _locateFile, which reads mainScriptUrlOrBlob.
                locateFile: (filePath) => new URL('/vendor/' + filePath, self.location.origin).href
            };
            if (typeof btoa === 'function' && typeof JSON !== 'undefined') {
                const glueUrl = new URL('/vendor/ffmpeg-core.js', self.location.origin).href;
                coreConfig.mainScriptUrlOrBlob = `${glueUrl}#${btoa(JSON.stringify({ wasmURL: wasmUrl }))}`;
            }
            const core = await createFFmpegCore(coreConfig);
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

    function safeUnmountAndRemoveDir(FS, dirPath) {
        if (!dirPath || !FS) return;
        if (typeof FS.unmount === 'function') {
            try { FS.unmount(dirPath); } catch (e) {}
        }
        if (typeof FS.rmdir === 'function') {
            try { FS.rmdir(dirPath); } catch (e) {}
        }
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
        let inV = `/in_v_${id}.${vExt}`;
        let inA = `/in_a_${id}.${aExt}`;
        let mountedDir = null;
        const outFile = `/out_${id}.${oExt}`;

        let core = null;
        let failed = false;
        try {
            core = await getFFmpegCore();
            recentLogs.length = 0;

            const hasBlobs = !!(msg.videoBlob && msg.audioBlob);
            const canUseWorkerFs = hasBlobs
                && core.FS
                && core.FS.filesystems
                && core.FS.filesystems.WORKERFS
                && typeof core.FS.mount === 'function'
                && typeof core.FS.mkdir === 'function';

            if (canUseWorkerFs) {
                mountedDir = `/in_${id}`;
                core.FS.mkdir(mountedDir);
                const vName = `in_v.${vExt}`;
                const aName = `in_a.${aExt}`;
                core.FS.mount(core.FS.filesystems.WORKERFS, {
                    blobs: [
                        { name: vName, data: msg.videoBlob },
                        { name: aName, data: msg.audioBlob }
                    ]
                }, mountedDir);
                inV = `${mountedDir}/${vName}`;
                inA = `${mountedDir}/${aName}`;
            } else {
                const videoBytes = hasBlobs
                    ? new Uint8Array(await msg.videoBlob.arrayBuffer())
                    : (msg.videoData instanceof Uint8Array ? msg.videoData : new Uint8Array(msg.videoData));
                const audioBytes = hasBlobs
                    ? new Uint8Array(await msg.audioBlob.arrayBuffer())
                    : (msg.audioData instanceof Uint8Array ? msg.audioData : new Uint8Array(msg.audioData));

                core.FS.writeFile(inV, videoBytes);
                core.FS.writeFile(inA, audioBytes);
            }

            if (typeof core.reset === 'function') core.reset();

            const args = ['-i', inV, '-i', inA, '-c', 'copy'];
            if (oExt === 'mp4') {
                args.push('-movflags', '+faststart');
            }
            args.push(outFile);

            const rc = core.exec(...args);
            if (typeof core.reset === 'function') core.reset();

            if (mountedDir) {
                safeUnmountAndRemoveDir(core.FS, mountedDir);
                mountedDir = null;
            } else {
                safeUnlink(core.FS, inV);
                safeUnlink(core.FS, inA);
            }

            if (rc !== 0) {
                const tail = recentLogs.slice(-5).join(' | ');
                throw new Error(`FFmpeg exited with code ${rc}${tail ? ': ' + tail : ''}`);
            }

            const outRaw = core.FS.readFile(outFile);
            const outCopy = (outRaw.byteOffset === 0 && outRaw.byteLength === outRaw.buffer.byteLength)
                ? outRaw
                : outRaw.slice();
            safeUnlink(core.FS, outFile);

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
                    if (mountedDir) {
                        safeUnmountAndRemoveDir(core.FS, mountedDir);
                    } else {
                        safeUnlink(core.FS, inV);
                        safeUnlink(core.FS, inA);
                    }
                    safeUnlink(core.FS, outFile);
                }
            }
        }
    };
})();
