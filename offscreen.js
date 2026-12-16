// =============================================================================
// CZDM offscreen.js v1.1.0
// FIX: Revoke blob URLs after use to prevent memory leaks
// =============================================================================

const DB_NAME   = 'CZDM_DB';
const DB_VERSION = 1;
let db = null;

const crcTable = new Uint32Array(256);

function initCRC32Table() {
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) {
            c = ((c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1));
        }
        crcTable[i] = c;
    }
}

function calculateCRC32Chunk(buffer, previousCrc32 = 0) {
    let crc  = previousCrc32 ^ (-1);
    const view = new Uint8Array(buffer);
    for (let i = 0; i < view.length; i++) {
        crc = (crc >>> 8) ^ crcTable[(crc ^ view[i]) & 0xFF];
    }
    return (crc ^ (-1)) >>> 0;
}

function initDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = (e) => {
            const d = e.target.result;
            if (!d.objectStoreNames.contains('chunks')) {
                d.createObjectStore('chunks', { keyPath: ['taskId', 'offset'] });
            }
        };
        request.onsuccess = (e) => { db = e.target.result; resolve(db); };
        request.onerror   = (e) => reject(e);
    });
}

async function iterateValidatedChunks(storageId, onChunk) {
    const keys = await new Promise((resolve, reject) => {
        const tx    = db.transaction(['chunks'], 'readonly');
        const store = tx.objectStore('chunks');
        const req   = store.getAllKeys(IDBKeyRange.bound([storageId, 0], [storageId, Infinity]));
        req.onsuccess = (e) => resolve(e.target.result);
        req.onerror   = (e) => reject(e.target.error);
    });

    if (!keys || keys.length === 0) throw new Error(`Storage empty (${storageId})`);

    let expectedOffset = 0;
    for (const key of keys) {
        const chunkOffset = key[1];
        const record = await new Promise((resolve, reject) => {
            const tx    = db.transaction(['chunks'], 'readonly');
            const store = tx.objectStore('chunks');
            const req   = store.get(key);
            req.onsuccess = (e) => resolve(e.target.result);
            req.onerror   = (e) => reject(e.target.error);
        });

        const chunkData = record?.data;
        if (typeof chunkOffset !== 'number' || !chunkData) {
            throw new Error(`Chunk data missing at offset ${expectedOffset}`);
        }
        if (chunkOffset !== expectedOffset) {
            throw new Error(`Chunk integrity mismatch at offset ${expectedOffset} (got ${chunkOffset})`);
        }

        await onChunk(chunkData);
        expectedOffset += chunkData.byteLength;
    }
    return expectedOffset;
}

async function readIDBStreamBuffer(storageId) {
    const parts = [];
    const totalBytes = await iterateValidatedChunks(storageId, (chunkData) => {
        parts.push(new Uint8Array(chunkData));
    });
    const combined = new Uint8Array(totalBytes);
    let pos = 0;
    for (const part of parts) {
        combined.set(part, pos);
        pos += part.length;
    }
    return combined;
}

async function processAssembly(taskId, filename) {
    if (!db) await initDB();

    // Track the blob URL so we can revoke it later
    let createdBlobUrl = null;
    let writable = null;

    try {
        const opfsRoot   = await navigator.storage.getDirectory();
        const fileHandle = await opfsRoot.getFileHandle(`czdm_${taskId}.bin`, { create: true });
        writable         = await fileHandle.createWritable();

        let currentCrc32 = 0;
        await iterateValidatedChunks(taskId, async (chunkData) => {
            currentCrc32 = calculateCRC32Chunk(chunkData, currentCrc32);
            await writable.write(chunkData);
        });

        await writable.close();
        writable = null; // Mark as successfully closed

        const file            = await fileHandle.getFile();
        const url             = URL.createObjectURL(file);
        createdBlobUrl        = url;
        const finalCrc32Hex   = currentCrc32.toString(16).padStart(8, '0').toUpperCase();

        chrome.runtime.sendMessage({
            action:   'assembly_report',
            taskId,
            success:  true,
            blobUrl:  url,
            crc32:    finalCrc32Hex
        }).catch(() => {});

    } catch (err) {
        // FIX(P2-BUG-06): Ensure writable is closed on error to prevent OPFS file locks
        if (writable) {
            try { await writable.close(); } catch (e) {}
        }
        // Clean up any blob URL if creation partially succeeded
        if (createdBlobUrl) {
            try { URL.revokeObjectURL(createdBlobUrl); } catch (e) {}
        }
        chrome.runtime.sendMessage({ action: 'assembly_report', taskId, success: false, error: err.message }).catch(() => {});
    }
}

let ffmpegWorker = null;
const pendingWorkerJobs = new Map();

function resetFFmpegWorker(errMsg) {
    if (ffmpegWorker) {
        try { ffmpegWorker.terminate(); } catch (e) {}
        ffmpegWorker = null;
    }
    for (const [, job] of pendingWorkerJobs) {
        job.reject(new Error(errMsg || 'FFmpeg worker reset'));
    }
    pendingWorkerJobs.clear();
}

function getFFmpegWorker() {
    if (ffmpegWorker) return ffmpegWorker;
    ffmpegWorker = new Worker('ffmpeg_worker.js');
    ffmpegWorker.onmessage = (event) => {
        const msg = event.data;
        if (!msg || !msg.id) return;
        const job = pendingWorkerJobs.get(msg.id);
        if (!job) return;
        pendingWorkerJobs.delete(msg.id);
        if (msg.ok) {
            job.resolve(new Uint8Array(msg.buffer));
        } else {
            const errMsg = msg.error || 'FFmpeg mux failed';
            job.reject(new Error(errMsg));
            resetFFmpegWorker(errMsg);
        }
    };
    ffmpegWorker.onerror = (err) => {
        resetFFmpegWorker(err && err.message ? err.message : 'FFmpeg worker crashed');
    };
    return ffmpegWorker;
}

function runFFmpegMux(payload) {
    return new Promise((resolve, reject) => {
        const id = crypto.randomUUID();
        const worker = getFFmpegWorker();
        pendingWorkerJobs.set(id, { resolve, reject });
        const useBlobs = !!(payload.videoBlob && payload.audioBlob);
        if (useBlobs) {
            worker.postMessage({
                id,
                action:    'mux',
                videoBlob: payload.videoBlob,
                audioBlob: payload.audioBlob,
                videoExt:  payload.videoExt,
                audioExt:  payload.audioExt,
                outputExt: payload.outputExt
            });
        } else {
            const vBuf = payload.videoData.buffer;
            const aBuf = payload.audioData.buffer;
            worker.postMessage(
                {
                    id,
                    action:    'mux',
                    videoData: payload.videoData,
                    audioData: payload.audioData,
                    videoExt:  payload.videoExt,
                    audioExt:  payload.audioExt,
                    outputExt: payload.outputExt
                },
                [vBuf, aBuf]
            );
        }
    });
}

async function safeRemoveOpfsEntry(opfsRoot, name) {
    if (!opfsRoot || typeof opfsRoot.removeEntry !== 'function' || !name) return;
    try { await opfsRoot.removeEntry(name); } catch (e) {}
}

async function writeIDBStreamToOpfsTemp(opfsRoot, tempName, storageId) {
    const tempHandle = await opfsRoot.getFileHandle(tempName, { create: true });
    let tempWritable = await tempHandle.createWritable();
    try {
        await iterateValidatedChunks(storageId, async (chunkData) => {
            await tempWritable.write(chunkData);
        });
        await tempWritable.close();
        tempWritable = null;
    } catch (err) {
        if (tempWritable) {
            try { await tempWritable.close(); } catch (e) {}
        }
        throw err;
    }
    return tempHandle.getFile();
}

async function processYouTubeMux(msg) {
    const { taskId, videoExt, audioExt, outputExt } = msg;
    if (!db) await initDB();

    let createdBlobUrl = null;
    let writable = null;
    let opfsRoot = null;
    const vTempName = `czdm_${taskId}.v.tmp`;
    const aTempName = `czdm_${taskId}.a.tmp`;

    try {
        opfsRoot = await navigator.storage.getDirectory();
        const vFile = await writeIDBStreamToOpfsTemp(opfsRoot, vTempName, `${taskId}:v`);
        const aFile = await writeIDBStreamToOpfsTemp(opfsRoot, aTempName, `${taskId}:a`);

        const canStreamBlobs = (typeof Blob !== 'undefined')
            && (vFile instanceof Blob)
            && (aFile instanceof Blob);

        const muxPayload = canStreamBlobs
            ? { videoBlob: vFile, audioBlob: aFile, videoExt, audioExt, outputExt }
            : {
                videoData: await readIDBStreamBuffer(`${taskId}:v`),
                audioData: await readIDBStreamBuffer(`${taskId}:a`),
                videoExt,
                audioExt,
                outputExt
            };

        const muxedBytes = await runFFmpegMux(muxPayload);

        const fileHandle = await opfsRoot.getFileHandle(`czdm_${taskId}.bin`, { create: true });
        writable         = await fileHandle.createWritable();

        const currentCrc32 = calculateCRC32Chunk(muxedBytes.buffer, 0);
        await writable.write(muxedBytes);
        await writable.close();
        writable = null;

        const file          = await fileHandle.getFile();
        const url           = URL.createObjectURL(file);
        createdBlobUrl      = url;
        const finalCrc32Hex = currentCrc32.toString(16).padStart(8, '0').toUpperCase();

        chrome.runtime.sendMessage({
            action:  'assembly_report',
            taskId,
            success: true,
            blobUrl: url,
            crc32:   finalCrc32Hex
        }).catch(() => {});
    } catch (err) {
        if (writable) {
            try { await writable.close(); } catch (e) {}
        }
        if (createdBlobUrl) {
            try { URL.revokeObjectURL(createdBlobUrl); } catch (e) {}
        }
        chrome.runtime.sendMessage({
            action:  'assembly_report',
            taskId,
            success: false,
            error:   err && err.message ? err.message : String(err)
        }).catch(() => {});
    } finally {
        await safeRemoveOpfsEntry(opfsRoot, vTempName);
        await safeRemoveOpfsEntry(opfsRoot, aTempName);
    }
}

const pendingSandboxRequests = new Map();
let sandboxLoaded = false;
let sandboxLoadWaiters = [];

function markSandboxReady() {
    sandboxLoaded = true;
    const waiters = sandboxLoadWaiters.splice(0);
    waiters.forEach(w => w.resolve());
}

function initSandboxBridge() {
    if (typeof document !== 'undefined' && document.readyState === 'complete') {
        sandboxLoaded = true;
    }
    const frame = document.getElementById('ytSandboxFrame');
    if (frame) {
        frame.addEventListener('load', markSandboxReady);
    }
    window.addEventListener('message', (event) => {
        const currentFrame = document.getElementById('ytSandboxFrame');
        if (!currentFrame || event.source !== currentFrame.contentWindow) return;
        if (event.origin !== 'null') return;
        const data = event.data;
        if (!data) return;
        if (data.type === 'yt_sandbox_ready') {
            markSandboxReady();
            return;
        }
        if (!data.id) return;
        const pending = pendingSandboxRequests.get(data.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingSandboxRequests.delete(data.id);
        pending.resolve(data);
    });
}

function waitForSandboxReady(timeoutMs = 3000) {
    if (sandboxLoaded) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const waiter = {
            resolve: () => { clearTimeout(t); resolve(); },
            reject:  (e) => { clearTimeout(t); reject(e); }
        };
        const t = setTimeout(() => {
            const idx = sandboxLoadWaiters.indexOf(waiter);
            if (idx >= 0) sandboxLoadWaiters.splice(idx, 1);
            reject(new Error('Sandbox iframe timed out before becoming ready'));
        }, timeoutMs);
        sandboxLoadWaiters.push(waiter);
    });
}

async function evalInSandbox(payload, timeoutMs) {
    const effectiveTimeout = timeoutMs || (payload && payload.useEjs ? 15000 : 5000);
    const frame = document.getElementById('ytSandboxFrame');
    if (!frame || !frame.contentWindow) {
        throw new Error('Sandbox frame unavailable');
    }
    await waitForSandboxReady(effectiveTimeout);

    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pendingSandboxRequests.delete(id);
            reject(new Error('Sandbox cipher evaluation timed out'));
        }, effectiveTimeout);
        pendingSandboxRequests.set(id, { resolve, reject, timer });
        frame.contentWindow.postMessage({
            id,
            type:          'eval_cipher',
            useEjs:        !!payload.useEjs,
            playerJsUrl:   payload.playerJsUrl || null,
            playerJs:      payload.playerJs || null,
            sigCode:       payload.sigCode || null,
            sigHelperName: payload.sigHelperName || null,
            nCode:         payload.nCode || null,
            items:         payload.items || []
        }, '*');
    });
}

initSandboxBridge();

async function cleanupOPFSFile(taskId) {
    try {
        const opfsRoot = await navigator.storage.getDirectory();
        await safeRemoveOpfsEntry(opfsRoot, `czdm_${taskId}.bin`);
        await safeRemoveOpfsEntry(opfsRoot, `czdm_${taskId}.v.tmp`);
        await safeRemoveOpfsEntry(opfsRoot, `czdm_${taskId}.a.tmp`);
    } catch (e) {}
}

async function cleanupOrphanedOPFS(activeIds) {
    try {
        const opfsRoot = await navigator.storage.getDirectory();
        for await (const [name] of opfsRoot.entries()) {
            if (name.startsWith('czdm_') && (name.endsWith('.bin') || name.endsWith('.v.tmp') || name.endsWith('.a.tmp'))) {
                const taskId = name.replace(/^czdm_/, '').replace(/\.(bin|v\.tmp|a\.tmp)$/, '');
                if (!activeIds.includes(taskId)) {
                    await opfsRoot.removeEntry(name);
                }
            }
        }
    } catch (e) {}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !msg) return false;
    if (msg.action === 'assemble_file') {
        processAssembly(msg.taskId, msg.filename);

    } else if (msg.action === 'assemble_yt_mux') {
        processYouTubeMux(msg);

    } else if (msg.action === 'eval_yt_cipher') {
        evalInSandbox(msg)
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
        return true;

    } else if (msg.action === 'cleanup_opfs') {
        cleanupOPFSFile(msg.taskId);

    } else if (msg.action === 'cleanup_orphaned_opfs') {
        cleanupOrphanedOPFS(msg.activeIds || []);

    } else if (msg.action === 'revoke_blob_url' && msg.url) {
        // FIX: Revoke the blob URL to free memory after Chrome finishes downloading
        try { URL.revokeObjectURL(msg.url); } catch (e) {}
    }
    return false;
});

initCRC32Table();
