// =============================================================================
// CZDM - Cyberzilla Download Manager | background.js v1.4.0
//
// Fix v1.4.0:
//   - [SECURITY] Menghapus auto-credential retry untuk mencegah cookie leakage.
//   - [SECURITY] Sanitasi URL sensitif sebelum disimpan ke history.
//   - [SECURITY] Fix XSS vector pada filename handling.
//   - [BUG] Fix task ID collision di batch import dengan crypto.randomUUID().
//   - [BUG] Fix task.loaded underflow saat multi-thread error bersamaan.
//   - [BUG] Fix Content-Range parsing untuk unknown total size (*/*).
//   - [BUG] Fix bandwidth throttle race condition.
//   - [BUG] Fix dead code revoke_blob action name mismatch.
//   - [BUG] Fix blanket return true di message listener.
//   - [BUG] Ensure offscreen document alive sebelum OPFS cleanup.
//   - [BUG] Error handling untuk saveState dan garbage collector.
// =============================================================================

if (typeof importScripts === 'function') {
    if (typeof CzdmSabr === 'undefined') {
        try { importScripts('vendor/sabr.min.js'); } catch (e) { console.error('CzDM: Failed to load vendor/sabr.min.js:', e); }
    }
    if (typeof CzdmYtCipher === 'undefined') {
        try { importScripts('yt_cipher.js'); } catch (e) { console.error('CzDM: Failed to load yt_cipher.js:', e); }
    }
}

const DB_NAME      = 'CZDM_DB';
const DB_VERSION   = 1;
const CHUNK_SIZE   = 1024 * 1024 * 1; // 1 MB
const SAVE_INTERVAL = 2000;

const BROWSER_CONN_LIMIT = 6;
const YT_POT_TTL_MS      = 30 * 60 * 1000;
const YT_POT_MAX         = 50;

let db                = null;
let tasks             = new Map();
let activeControllers = new Map();
let lastSaveTime      = 0;
let broadcastInterval = null;
let broadcastPending  = false;
let assemblyQueue            = [];
let isAssembling             = false;
let assemblyDispatched       = false;
let activeAssemblyTaskId     = null;
const cancelledAssemblyIds   = new Set();
let offscreenCreatingPromise = null;
const potCache               = new Map();
const sabrSessionCache       = new Map();
const tabActiveVideo         = new Map();
const playerJsCache          = new Map();
const sabrDrainPromises      = new Map();
const sabrHardAborters       = new Map();

const bwThrottle = {
    nextSlot: 0,
    async check(amount, signal) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const limit = (appSettings.bandwidthLimit || 0) * 1024;
        if (!limit || limit <= 0 || !amount || amount <= 0) return;

        const now = Date.now();
        const startAt = Math.max(now, this.nextSlot);
        const durationMs = (amount / limit) * 1000;
        this.nextSlot = Math.min(startAt + durationMs, now + 5000);

        const delay = startAt - now;
        if (delay <= 0) return;

        await new Promise((resolve, reject) => {
            const onAbort = () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
            };
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, delay);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }
};

let appSettings = {
    theme:                'auto',
    autoOverride:         true,
    maxConcurrent:        3,
    maxThreads:           8,
    interceptExts:        'zip, rar, 7z, iso, exe, msi, apk, mp4, mkv, avi, mp3, pdf, dmg, pkg',
    minSizeMB:            5,
    notifications:        true,
    downloadLocation:     'default',
    showPrompt:           false,
    showPageNotification: false,
    bandwidthLimit:       0,
    maxRetries:           3
};

function initDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
            const d = e.target.result;
            if (d.objectStoreNames.contains('chunks')) d.deleteObjectStore('chunks');
            d.createObjectStore('chunks', { keyPath: ['taskId', 'offset'] });
        };
        req.onsuccess = (e) => { db = e.target.result; resolve(db); };
        req.onerror   = (e) => reject(e);
    });
}

function rehydrateThreadStates(threadStates) {
    if (!Array.isArray(threadStates)) return [];
    return threadStates.map(th => {
        const committed = (typeof th.flushed === 'number')
            ? th.flushed
            : (typeof th.current === 'number' ? th.current : (th.start || 0));
        return {
            index:    th.index,
            start:    th.start || 0,
            end:      th.end || 0,
            current:  committed,
            flushed:  committed,
            complete: !!th.complete
        };
    });
}

function serializeThreadStates(threads) {
    if (!Array.isArray(threads)) return [];
    return threads.map(th => {
        const committed = (typeof th.flushed === 'number') ? th.flushed : (th.current || 0);
        return {
            index:    th.index,
            start:    th.start,
            end:      th.end,
            current:  committed,
            flushed:  committed,
            complete: !!th.complete
        };
    });
}

function computeLoadedFromThreads(threads) {
    if (!Array.isArray(threads)) return 0;
    return threads.reduce((sum, th) => sum + Math.max(0, (th.flushed ?? th.current ?? 0) - th.start), 0);
}

async function restoreState() {
    const res = await chrome.storage.local.get(['tasks', 'settings']);
    if (res.settings) appSettings = Object.assign({}, appSettings, res.settings);

    let resumedCount = 0;
    if (res.tasks) {
        try {
            tasks = new Map(res.tasks);
        } catch (e) {
            console.error('CzDM: Corrupt task data, resetting:', e.message);
            tasks = new Map();
        }
        tasks.forEach(t => {
            if (['running', 'assembling', 'queued'].includes(t.status)) {
                t.status = 'paused';
                resumedCount++;
            }
            t.useCredentials = false;
            t.speed          = 0;
            t.isConnecting   = false;
            t.retryAfter     = 0;
            delete t.blobUrl;

            if (t.type === 'yt_muxed' && t.videoStream && t.audioStream) {
                t.videoStream.threads = rehydrateThreadStates(t.videoStream.threadStates);
                t.audioStream.threads = rehydrateThreadStates(t.audioStream.threadStates);
                if (t.videoStream.threads.length > 0) {
                    t.videoStream.loaded = computeLoadedFromThreads(t.videoStream.threads);
                }
                if (t.audioStream.threads.length > 0) {
                    t.audioStream.loaded = computeLoadedFromThreads(t.audioStream.threads);
                }
                t.loaded = (t.videoStream.loaded || 0) + (t.audioStream.loaded || 0);
                t.threads = [];
            } else {
                t.threads = rehydrateThreadStates(t.threadStates);
                if (t.threads.length > 0) {
                    t.loaded = computeLoadedFromThreads(t.threads);
                }
            }
            t.prevLoaded = t.loaded || 0;
            t.retryCount = t.retryCount || 0;
            if (t.priority === undefined || t.priority === null) t.priority = 50;
        });

        normalizePriorities();
        updateBadge();

        if (resumedCount > 0) {
            notifyUser(
                'CzDM - Downloads Paused',
                `${resumedCount} download(s) paused after browser restart. Open CzDM to resume.`
            );
        }

        // FIX: Pastikan state paused tersimpan kembali ke storage agar persisten
        saveState(true);
    }
    startBroadcastLoop();
    runGarbageCollector();
}

function sanitizeTaskForBroadcast(t) {
    const { checkCompletion, handleError, blobUrl, sabrResume, ...dto } = t;
    return dto;
}

function getBroadcastTasks() {
    return Array.from(tasks.values()).map(sanitizeTaskForBroadcast);
}

function saveState(force = false) {
    const now = Date.now();
    if (!force && (now - lastSaveTime < SAVE_INTERVAL)) return;
    lastSaveTime = now;
    const serialized = Array.from(tasks.entries()).map(([id, t]) => {
        const { speed, remainingTime, isConnecting, checkCompletion, handleError, threads, blobUrl, ...cleanTask } = t;
        if (t.type === 'yt_muxed' && t.videoStream && t.audioStream) {
            const { threads: vTh, ...cleanV } = t.videoStream;
            const { threads: aTh, ...cleanA } = t.audioStream;
            cleanV.threadStates = serializeThreadStates(vTh);
            cleanA.threadStates = serializeThreadStates(aTh);
            if (cleanV.threadStates.length > 0) cleanV.loaded = computeLoadedFromThreads(cleanV.threadStates);
            if (cleanA.threadStates.length > 0) cleanA.loaded = computeLoadedFromThreads(cleanA.threadStates);
            cleanTask.videoStream  = cleanV;
            cleanTask.audioStream  = cleanA;
            cleanTask.threadStates = [];
            cleanTask.loaded       = (cleanV.loaded || 0) + (cleanA.loaded || 0);
        } else {
            cleanTask.threadStates = serializeThreadStates(threads);
            if (cleanTask.threadStates.length > 0) {
                cleanTask.loaded = computeLoadedFromThreads(cleanTask.threadStates);
            }
        }
        const copy = JSON.parse(JSON.stringify(cleanTask));
        return [id, copy];
    });
    chrome.storage.local.set({ tasks: serialized }, () => {
        if (chrome.runtime.lastError) {
            console.error('CzDM: Failed to save state:', chrome.runtime.lastError.message);
            // FIX(P2-BUG-05): Notify user about save failure
            notifyUser('CzDM - Warning', 'Failed to save download state. Progress may be lost on restart.', true);
        }
    });
}

function throttledSave() { saveState(false); }

function getNextPriority() {
    let max = 0;
    tasks.forEach(t => {
        if (t.status !== 'completed' && t.status !== 'error' && (t.priority || 0) > max) {
            max = t.priority;
        }
    });
    return max + 10;
}

function normalizePriorities() {
    const activeTasks = Array.from(tasks.values())
        .filter(t => t.status !== 'completed' && t.status !== 'error')
        .sort((a, b) => (a.priority || 50) - (b.priority || 50));
    activeTasks.forEach((t, i) => { t.priority = (i + 1) * 10; });
}

function movePriority(taskId, direction) {
    const activeTasks = Array.from(tasks.values())
        .filter(t => t.status !== 'completed' && t.status !== 'error')
        .sort((a, b) => (a.priority || 0) - (b.priority || 0));

    const idx = activeTasks.findIndex(t => t.id === taskId);
    if (idx < 0) return;

    if (direction === 'up' && idx > 0) {
        [activeTasks[idx], activeTasks[idx - 1]] = [activeTasks[idx - 1], activeTasks[idx]];
    } else if (direction === 'down' && idx < activeTasks.length - 1) {
        [activeTasks[idx], activeTasks[idx + 1]] = [activeTasks[idx + 1], activeTasks[idx]];
    } else {
        return;
    }

    activeTasks.forEach((t, i) => { t.priority = (i + 1) * 10; });

    saveState(true);
    broadcast();
}

function getActiveTaskCountForHost(hostname) {
    let count = 0;
    tasks.forEach(t => {
        if (t.status === 'running' || t.status === 'assembling') {
            try {
                if (new URL(t.finalUrl || t.url).hostname === hostname) count++;
            } catch (e) {}
        }
    });
    return count;
}

function getEffectiveMaxThreads(hostname) {
    const activeSameHost = Math.max(1, getActiveTaskCountForHost(hostname));
    const availableConns = BROWSER_CONN_LIMIT - 1;
    const fairShare      = Math.max(1, Math.floor(availableConns / activeSameHost));
    return Math.min(appSettings.maxThreads, fairShare);
}

function startBroadcastLoop() {
    if (broadcastInterval) clearInterval(broadcastInterval);
    broadcastInterval = setInterval(() => {
        let needsBroadcast = false;
        tasks.forEach(task => {
            if (task.status === 'running' || task.status === 'assembling') {
                if (typeof task.downloadDuration !== 'number') task.downloadDuration = 0;
                task.downloadDuration += 1000;
            }
            if (task.status === 'running') {
                const diff       = Math.max(0, task.loaded - (task.prevLoaded || 0));
                task.speed       = diff;
                task.prevLoaded  = task.loaded;
                task.remainingTime = (task.speed > 0 && task.total > 0)
                    ? Math.ceil((task.total - task.loaded) / task.speed) : -1;
                needsBroadcast   = true;
            } else {
                task.speed = 0;
                if (task.status === 'assembling') needsBroadcast = true;
            }
        });
        // FIX(BUG-02): Check for retry-ready tasks
        const now = Date.now();
        const hasRetryReady = Array.from(tasks.values())
            .some(t => t.status === 'queued' && t.retryAfter && t.retryAfter <= now);
        if (hasRetryReady) processQueue();
        if (isAssembling && assemblyDispatched) recoverStuckAssemblyIfOffscreenGone();

        if (needsBroadcast) broadcast();
    }, 1000);
}

function broadcast() {
    if (broadcastPending) return;
    broadcastPending = true;
    setTimeout(() => {
        broadcastPending = false;
        updateBadge();
        chrome.runtime.sendMessage({
            action: 'update_list',
            tasks: getBroadcastTasks()
        }).catch(() => {});
    }, 200);
}

async function runGarbageCollector() {
    try {
        if (!db) await initDB();
        const tx    = db.transaction(['chunks'], 'readwrite');
        const store = tx.objectStore('chunks');
        store.openCursor().onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
                const baseId = String(cursor.value.taskId || '').replace(/:(v|a)$/, '');
                if (!tasks.has(baseId)) cursor.delete();
                cursor.continue();
            }
        };
    } catch (e) {
        console.error('CzDM: Garbage collector failed:', e.message);
    }
}

async function ensureOffscreenDocument(justification = 'Background Storage Processing') {
    if (await chrome.offscreen.hasDocument()) return;
    if (offscreenCreatingPromise) return offscreenCreatingPromise;
    offscreenCreatingPromise = (async () => {
        try {
            if (!(await chrome.offscreen.hasDocument())) {
                await chrome.offscreen.createDocument({
                    url: 'offscreen.html',
                    reasons: ['BLOBS'],
                    justification
                });
            }
        } finally {
            offscreenCreatingPromise = null;
        }
    })();
    return offscreenCreatingPromise;
}

async function cleanupOpfsAndBlob(taskId, blobUrl = null, justification = 'Cleanup OPFS Storage') {
    try {
        await ensureOffscreenDocument(justification);
        if (blobUrl) {
            await chrome.runtime.sendMessage({ action: 'revoke_blob_url', url: blobUrl }).catch(() => {});
        }
        if (taskId) {
            await chrome.runtime.sendMessage({ action: 'cleanup_opfs', taskId }).catch(() => {});
        }
    } catch (e) {}
}

async function cleanupTaskStorage(taskId, blobUrl = null) {
    await cleanupDB(taskId);
    await cleanupOpfsAndBlob(taskId, blobUrl, 'Cleanup OPFS Storage');
}

async function cleanOrphanedOPFS() {
    // FIX(P3-BUG-01): Skip cleanup if assembly is in progress to prevent deleting active OPFS files
    if (isAssembling || assemblyQueue.length > 0) return;
    try {
        await ensureOffscreenDocument('Cleanup OPFS Storage');
        await chrome.runtime.sendMessage({
            action: 'cleanup_orphaned_opfs', activeIds: Array.from(tasks.keys())
        }).catch(() => {});
    } catch (e) {}
}

function getRunningCount() {
    let n = 0;
    tasks.forEach(t => { if (t.status === 'running' || t.status === 'assembling') n++; });
    return n;
}

function updateBadge() {
    try {
        const count = getRunningCount();
        chrome.action.setBadgeText({ text: count > 0 ? count.toString() : '' });
        if (count > 0) chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
    } catch (e) {}
    // FIX(P2-BUG-02): Only keep alarm alive when there are active/queued tasks
    const needsKeepalive = Array.from(tasks.values())
        .some(t => ['running', 'assembling', 'queued'].includes(t.status));
    if (needsKeepalive) chrome.alarms.create('czdm_keepalive', { periodInMinutes: 0.5 });
    else chrome.alarms.clear('czdm_keepalive');
}

function notifyUser(title, message, force = false) {
    try {
        if (!force && !appSettings.notifications) return;
        chrome.notifications.create({ type: 'basic', iconUrl: 'img/128x128.png', title, message: message || '' });
    } catch (e) {}
}

function isValidHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const u = new URL(rawUrl.trim());
        return u.protocol === 'http:' || u.protocol === 'https:';
    } catch (e) {
        return false;
    }
}

function extractSafeFilenameFromUrl(rawUrl, fallback = 'download') {
    if (!rawUrl || typeof rawUrl !== 'string') return fallback;
    try {
        const u = new URL(rawUrl.trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallback;
        const segments = u.pathname.split('/').filter(Boolean);
        let name = segments.length > 0 ? segments[segments.length - 1] : '';
        if (!name) return fallback;
        try { name = decodeURIComponent(name); } catch (e) {}
        name = name.replace(/^.*[\\/]/, '').trim();
        if (!name || name === '.' || name === '..') return fallback;
        return name;
    } catch (e) {
        return fallback;
    }
}

function parseGoogleDriveLink(url) {
    if (!url || typeof url !== 'string') return url;
    try {
        const u = new URL(url.trim());
        if (u.hostname !== 'drive.google.com') return url;
        const m = u.pathname.match(/\/(?:file\/d|open|uc)\/([a-zA-Z0-9_-]+)/)
            || u.pathname.match(/\/d\/([a-zA-Z0-9_-]+)/);
        if (m && m[1]) return `https://drive.google.com/uc?export=download&id=${m[1]}`;
    } catch (e) {}
    return url;
}

function parseContentDisposition(disp) {
    if (!disp || typeof disp !== 'string') return null;
    const rfc5987 = disp.match(/filename\*\s*=\s*["']?[^';\r\n]*'[^';\r\n]*'([^;\r\n"']+)/i);
    if (rfc5987 && rfc5987[1]) {
        let name = rfc5987[1].trim();
        try { name = decodeURIComponent(name); } catch (e) {}
        name = name.replace(/^.*[\\/]/, '').trim();
        if (name) return name;
    }
    const simple = disp.match(/filename\s*=\s*["']?([^"';\r\n]+)["']?/i);
    if (simple && simple[1]) {
        let name = simple[1].trim();
        try { name = decodeURIComponent(name); } catch (e) {}
        name = name.replace(/^.*[\\/]/, '').trim();
        if (name) return name;
    }
    return null;
}

function parseContentRangeTotal(header) {
    if (!header || typeof header !== 'string') return 0;
    const parts = header.split('/');
    if (parts.length < 2) return 0;
    const total = parts[1].trim();
    if (!total || total === '*') return 0;
    const n = parseInt(total, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

const SENSITIVE_URL_KEYS = new Set([
    'token', 'access_token', 'auth', 'key', 'apikey', 'api_key',
    'secret', 'password', 'passwd', 'session', 'sid',
    'x-amz-security-token', 'x-amz-credential', 'x-amz-signature',
    'x-goog-signature', 'sig', 'signature', 'jwt',
    'expires', 'awsaccesskeyid', 'policy', 'key-pair-id',
    'sv', 'se', 'sr', 'sp', 'st', 'skoid', 'sktid', 'sksig',
    'auth_token', 'bearer', 'refresh_token', 'client_secret',
    'session_id', 'hmac', 'nonce', 'code', 'ticket',
    'pass', 'pwd', 'authorization', 'private_key'
]);

function sanitizeUrlForHistory(url) {
    try {
        const u = new URL(url);
        u.username = '';
        u.password = '';
        for (const [key] of [...u.searchParams]) {
            if (SENSITIVE_URL_KEYS.has(key.toLowerCase())) {
                u.searchParams.set(key, '[REDACTED]');
            }
        }
        if (u.hash && u.hash.length > 1) {
            const fragLower = u.hash.slice(1).toLowerCase();
            const fragTokens = fragLower.split(/[^a-z0-9_-]+/).filter(Boolean);
            const hasSensitiveFrag = fragLower.includes('=')
                || fragTokens.some(tok => SENSITIVE_URL_KEYS.has(tok));
            if (hasSensitiveFrag) u.hash = '#[REDACTED]';
        }
        return u.toString();
    } catch (e) {
        return url;
    }
}

// FIX(P3-BUG-03): Sanitize filename to remove characters illegal on Windows/macOS
function sanitizeFilename(name) {
    if (!name || typeof name !== 'string') return 'download';
    let clean = name
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^[.\s]+|[.\s]+$/g, '');
    if (!clean) return 'download';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(clean)) {
        clean = '_' + clean;
    }
    if (clean.length > 200) {
        const lastDot = clean.lastIndexOf('.');
        if (lastDot > 0) {
            const ext = clean.slice(lastDot);
            if (ext.length <= 32) {
                const maxStem = 200 - ext.length;
                let stem = clean.slice(0, maxStem).replace(/[.\s]+$/g, '');
                if (!stem) stem = '_';
                clean = stem + ext;
            } else {
                clean = clean.slice(0, 200).replace(/[.\s]+$/g, '');
            }
        } else {
            clean = clean.slice(0, 200).replace(/[.\s]+$/g, '');
        }
    }
    return clean || 'download';
}

const HISTORY_MAX = 200;
let historyWriteChain = Promise.resolve();

function enqueueHistoryWrite(entry) {
    historyWriteChain = historyWriteChain.then(async () => {
        try {
            const res = await chrome.storage.local.get('downloadHistory');
            const history = Array.isArray(res.downloadHistory) ? res.downloadHistory : [];
            history.unshift(entry);
            if (history.length > HISTORY_MAX) history.splice(HISTORY_MAX);
            await chrome.storage.local.set({ downloadHistory: history });
        } catch (e) {
            console.error('CzDM: Failed to write downloadHistory:', e);
        }
    });
    return historyWriteChain;
}

function addToHistory(task) {
    return enqueueHistoryWrite({
        id:         task.id,
        filename:   task.filename,
        url:        sanitizeUrlForHistory(task.url),
        size:       task.total,
        mime:       task.mime || '-',
        status:     task.status,
        serverHash: task.serverHash || '-',
        localCrc32: task.localCrc32 || '-',
        sha256:     task.sha256 || '-',
        timestamp:  Date.now(),
        duration:   task.downloadDuration || 0,
        retryCount: task.retryCount || 0
    });
}

function clearHistorySerialized() {
    let ok = true;
    historyWriteChain = historyWriteChain.then(() => new Promise((resolve) => {
        chrome.storage.local.set({ downloadHistory: [] }, () => {
            if (chrome.runtime.lastError) {
                ok = false;
                console.error('CzDM: Failed to clear history:', chrome.runtime.lastError.message);
            }
            resolve();
        });
    }));
    return historyWriteChain.then(() => ok);
}

// FIX(P2-BUG-02): Keepalive alarm is now managed dynamically by updateBadge()
chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== 'czdm_keepalive') return;
    await initPromise;
    const hasActive = Array.from(tasks.values())
        .some(t => t.status === 'running' || t.status === 'assembling');
    if (hasActive) chrome.runtime.getPlatformInfo();
    if (isAssembling && assemblyDispatched) await recoverStuckAssemblyIfOffscreenGone();
    // FIX(BUG-02): Also process retry-ready tasks on keepalive wakeup
    processQueue();
});

chrome.storage.onChanged.addListener(async (changes, ns) => {
    if (ns === 'local' && changes.settings) {
        await initPromise;
        appSettings = Object.assign({}, appSettings, changes.settings.newValue);
        bwThrottle.nextSlot = 0;
        processQueue();
    }
});

chrome.downloads.onCreated.addListener(async (item) => {
    if (item.byExtensionId === chrome.runtime.id) return;
    if (!isValidHttpUrl(item.url)) return;

    // FIX: Cegah intercept "ghost downloads" atau restore otomatis dari Chrome
    if (item.state !== 'in_progress') return;
    const itemStartTime = new Date(item.startTime).getTime();
    if (!Number.isFinite(itemStartTime) || (Date.now() - itemStartTime > 15000)) return; // Abaikan jika download dimulai dari lebih 15 detik yang lalu

    await initPromise;
    if (!appSettings.autoOverride) return;

    const interceptExts = appSettings.interceptExts.split(',')
        .map(e => e.trim().toLowerCase()).filter(Boolean);
    const fname = item.filename || '';
    let fileExt = fname.includes('.') ? fname.split('.').pop().toLowerCase() : '';

    if (!interceptExts.includes(fileExt)) {
        try {
            // FIX(BUG-07): Use strict regex to prevent false positives
            // e.g. '.executive' no longer matches '.exe'
            const decoded = decodeURIComponent(item.url).toLowerCase();
            const matched = interceptExts.find(ext => {
                const escaped = ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                return new RegExp(`\\.${escaped}(?:[?#]|$)`, 'i').test(decoded);
            });
            if (matched) fileExt = matched;
        } catch (e) {}
    }

    const knownAndLarge = item.fileSize > 0
        && item.fileSize > (appSettings.minSizeMB * 1024 * 1024);

    if (!interceptExts.includes(fileExt) && !knownAndLarge) return;

    chrome.downloads.cancel(item.id, () => {
        chrome.downloads.erase({ id: item.id });
        if (appSettings.showPrompt) {
            const rawSafeName = (item.filename && item.filename.trim())
                ? item.filename.replace(/^.*[\\/]/, '').trim()
                : '';
            const safeName = (rawSafeName && rawSafeName !== '.' && rawSafeName !== '..')
                ? rawSafeName
                : extractSafeFilenameFromUrl(item.url, 'Unknown File');
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                if (tabs && tabs[0] && tabs[0].id) {
                    chrome.tabs.sendMessage(tabs[0].id, {
                        action: 'show_page_prompt',
                        filename: safeName, fileSize: item.fileSize
                    }, (res) => {
                        if (chrome.runtime.lastError || (res && res.download)) {
                            queueDownload(item.url, item.filename);
                        }
                    });
                } else {
                    queueDownload(item.url, item.filename);
                }
            });
        } else {
            queueDownload(item.url, item.filename);
        }
    });
});

chrome.downloads.onChanged.addListener(async (delta) => {
    if (!delta.state) return;
    const cur = delta.state.current;
    if (cur !== 'complete' && cur !== 'interrupted') return;
    await initPromise;
    for (const [, t] of tasks.entries()) {
        if (t.downloadId === delta.id) {
            const blobToRevoke = t.blobUrl || null;
            t.blobUrl = null;
            if (cur === 'interrupted' && t.status === 'completed') {
                t.status = 'error';
                saveState(true);
                broadcast();
            }
            setTimeout(() => {
                cleanupTaskStorage(t.id, blobToRevoke);
            }, 1000);
            break;
        }
    }
});

chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.removeAll(() => {
        if (chrome.runtime.lastError) {
            console.warn('CzDM: contextMenus.removeAll error:', chrome.runtime.lastError.message);
        }
        chrome.contextMenus.create({
            id: 'czdm-download', title: 'Download with CZDM',
            contexts: ['link', 'image', 'video', 'audio']
        }, () => {
            if (chrome.runtime.lastError) {
                console.warn('CzDM: contextMenus.create error:', chrome.runtime.lastError.message);
            }
        });
    });
});

chrome.contextMenus.onClicked.addListener(async (info) => {
    if (info.menuItemId === 'czdm-download') {
        await initPromise;
        const url = info.linkUrl || info.srcUrl;
        if (url && isValidHttpUrl(url)) queueDownload(url);
    }
});

function bytesToBase64Url(u8) {
    let bin = '';
    for (let i = 0; i < u8.length; i++) {
        bin += String.fromCharCode(u8[i]);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function setLruCacheEntry(map, key, val, maxEntries = YT_POT_MAX) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    if (map.size > maxEntries) {
        map.delete(map.keys().next().value);
    }
}

if (chrome.webRequest && chrome.webRequest.onBeforeRequest) {
    const handleGooglevideoRequest = (details) => {
        try {
            const u = new URL(details.url);
            const now = Date.now();
            const docVideoId = u.searchParams.get('docid') || '';
            const tabId = (typeof details.tabId === 'number' && details.tabId >= 0) ? details.tabId : -1;
            const streamId = u.searchParams.get('id') || '';

            const pot = u.searchParams.get('pot');
            if (pot) {
                if (docVideoId) {
                    if (tabId >= 0) setLruCacheEntry(potCache, `${tabId}:${docVideoId}`, { pot, updatedAt: now });
                    setLruCacheEntry(potCache, `video:${docVideoId}`, { pot, updatedAt: now });
                } else if (tabId >= 0) {
                    setLruCacheEntry(potCache, `tab:${tabId}`, { pot, updatedAt: now });
                }
            }

            if (details.method === 'POST'
                && !u.searchParams.get('oad')
                && details.requestBody
                && Array.isArray(details.requestBody.raw)
                && details.requestBody.raw.length > 0
                && typeof CzdmSabr !== 'undefined'
                && CzdmSabr.VideoPlaybackAbrRequest) {
                let totalLen = 0;
                const chunks = [];
                for (const part of details.requestBody.raw) {
                    if (part && part.bytes) {
                        const view = new Uint8Array(part.bytes);
                        chunks.push(view);
                        totalLen += view.byteLength;
                    }
                }
                if (totalLen > 0) {
                    const combined = new Uint8Array(totalLen);
                    let pos = 0;
                    for (const c of chunks) {
                        combined.set(c, pos);
                        pos += c.byteLength;
                    }
                    const dec = CzdmSabr.VideoPlaybackAbrRequest.decode(combined);
                    const rawPot = dec && dec.streamerContext && dec.streamerContext.poToken;
                    if (rawPot && rawPot.length > 30) {
                        const entry = {
                            poTokenB64: bytesToBase64Url(rawPot),
                            clientInfo: dec.streamerContext.clientInfo ? { ...dec.streamerContext.clientInfo } : null,
                            streamId,
                            updatedAt:  now
                        };
                        const resolvedVid = docVideoId || (tabId >= 0 ? tabActiveVideo.get(tabId) || '' : '');
                        if (streamId) setLruCacheEntry(sabrSessionCache, `id:${streamId}`, entry);
                        if (resolvedVid) {
                            if (tabId >= 0) setLruCacheEntry(sabrSessionCache, `${tabId}:${resolvedVid}`, entry);
                            setLruCacheEntry(sabrSessionCache, `video:${resolvedVid}`, entry);
                        }
                        if (tabId >= 0) setLruCacheEntry(sabrSessionCache, `tab:${tabId}`, entry);
                    }
                }
            }
        } catch (e) {}
    };

    const wrFilter = { urls: ['*://*.googlevideo.com/videoplayback*'] };
    try {
        chrome.webRequest.onBeforeRequest.addListener(handleGooglevideoRequest, wrFilter, ['requestBody']);
    } catch (e) {
        chrome.webRequest.onBeforeRequest.addListener(handleGooglevideoRequest, wrFilter);
    }
}

function getCachedSabrSession(tabId, videoId, sabrUrl, minUpdatedAt = 0) {
    const now = Date.now();
    let streamId = '';
    try {
        if (sabrUrl) streamId = new URL(sabrUrl).searchParams.get('id') || '';
    } catch (e) {}
    const candidates = [];
    if (streamId) candidates.push(`id:${streamId}`);
    if (typeof tabId === 'number' && tabId >= 0 && videoId) candidates.push(`${tabId}:${videoId}`);
    if (videoId) candidates.push(`video:${videoId}`);
    if (minUpdatedAt > 0 && typeof tabId === 'number' && tabId >= 0) candidates.push(`tab:${tabId}`);
    for (const key of candidates) {
        const entry = sabrSessionCache.get(key);
        if (!entry) continue;
        if (now - entry.updatedAt > YT_POT_TTL_MS) {
            sabrSessionCache.delete(key);
            continue;
        }
        if (entry.updatedAt >= minUpdatedAt) {
            if (key.startsWith('tab:') && streamId && entry.streamId && entry.streamId !== streamId) {
                continue;
            }
            return entry;
        }
    }
    return null;
}

function getCachedPot(tabId, videoId) {
    const now = Date.now();
    const candidates = [];
    if (typeof tabId === 'number' && tabId >= 0 && videoId) candidates.push(`${tabId}:${videoId}`);
    if (videoId) candidates.push(`video:${videoId}`);
    if (typeof tabId === 'number' && tabId >= 0) candidates.push(`tab:${tabId}`);
    for (const key of candidates) {
        const entry = potCache.get(key);
        if (entry) {
            if (now - entry.updatedAt <= YT_POT_TTL_MS) return entry.pot;
            potCache.delete(key);
        }
    }
    return null;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return false;
    if (!msg || typeof msg.action !== 'string') return false;

    switch (msg.action) {

        case 'add_task':
            initPromise.then(() => queueDownload(msg.url));
            break;

        case 'add_yt_task':
            initPromise.then(() => queueYouTubeTask(msg));
            break;

        case 'resolve_yt_streams':
            initPromise
                .then(() => handleResolveYtStreams(msg, sendResponse))
                .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : 'Resolution failed' }));
            return true;

        case 'add_batch_tasks':
            initPromise.then(() => {
                (Array.isArray(msg.urls) ? msg.urls : []).forEach(url => queueDownload(url));
            });
            break;

        case 'get_tasks':
            initPromise
                .then(() => sendResponse(getBroadcastTasks()))
                .catch(() => sendResponse([]));
            return true;

        case 'open_file':
            initPromise.then(() => { if (msg.downloadId) chrome.downloads.open(msg.downloadId); });
            break;

        case 'open_folder':
            initPromise.then(() => { if (msg.downloadId) chrome.downloads.show(msg.downloadId); });
            break;

        case 'get_history':
            initPromise
                .then(() => historyWriteChain.catch(() => {}))
                .then(() => chrome.storage.local.get('downloadHistory'))
                .then((res) => sendResponse(res.downloadHistory || []))
                .catch(() => sendResponse([]));
            return true;

        case 'clear_history':
            initPromise
                .then(() => clearHistorySerialized())
                .then((ok) => sendResponse({ ok }))
                .catch(() => sendResponse({ ok: false }));
            return true;

        case 'check_url':
            initPromise
                .then(() => handleCheckUrl(msg.url, sendResponse))
                .catch(() => sendResponse({ success: false }));
            return true;

        case 'pause_task':
            initPromise.then(() => {
                const task = tasks.get(msg.id);
                if (task && (task.status === 'running' || task.status === 'queued')) {
                    task.status       = 'paused';
                    task.isConnecting = false;
                    // FIX(P2-BUG-07): Clear retryAfter when pausing
                    task.retryAfter   = 0;
                    if (activeControllers.has(task.id)) {
                        activeControllers.get(task.id).abort();
                        activeControllers.delete(task.id);
                    }
                    saveState(true); broadcast(); processQueue();
                }
            });
            break;

        case 'resume_task':
            initPromise.then(() => {
                const task = tasks.get(msg.id);
                if (task && (task.status === 'paused' || task.status === 'error')) {
                    if (activeControllers.has(task.id)) {
                        activeControllers.get(task.id).abort();
                        activeControllers.delete(task.id);
                    }
                    task.status       = 'queued';
                    task.retryCount   = 0;
                    task.retryAfter   = 0;
                    task.prevLoaded   = task.loaded;
                    task.isConnecting = false;
                    saveState(true); broadcast(); processQueue();
                }
            });
            break;

        case 'cancel_task':
            initPromise.then(() => cancelTask(msg.id));
            break;

        case 'clear_tasks':
            initPromise.then(() => {
                tasks.forEach((task, id) => {
                    if (task.status === 'completed' || task.status === 'error') {
                        const blobToRevoke = task.blobUrl || null;
                        tasks.delete(id);
                        cleanupTaskStorage(id, blobToRevoke);
                    }
                });
                saveState(true); broadcast(); updateBadge();
            });
            break;

        case 'move_priority':
            initPromise.then(() => movePriority(msg.id, msg.direction));
            break;

        case 'assembly_report':
            initPromise.then(() => handleAssemblyReport(msg));
            break;
    }
    return false;
});

function processQueue() {
    if (getRunningCount() >= appSettings.maxConcurrent) return;
    const now = Date.now();
    const queued = Array.from(tasks.values())
        // FIX(BUG-02): Skip tasks with pending retry delay
        .filter(t => t.status === 'queued' && (!t.retryAfter || t.retryAfter <= now))
        .sort((a, b) => (a.priority || 0) - (b.priority || 0));
    for (const task of queued) {
        if (getRunningCount() >= appSettings.maxConcurrent) break;
        task.status       = 'running';
        task.isConnecting = true;
        startDownload(task);
    }
    updateBadge();
}

async function queueDownload(rawUrl, providedFilename = '') {
    if (!isValidHttpUrl(rawUrl)) return;
    const url = parseGoogleDriveLink(rawUrl.trim());
    if (!isValidHttpUrl(url)) return;

    // FIX: Cegah duplikasi task jika file dengan URL yang sama sedang aktif (termasuk dipause)
    let isDuplicate = false;
    for (const t of tasks.values()) {
        if (t.url === url && ['queued', 'running', 'assembling', 'paused'].includes(t.status)) {
            isDuplicate = true;
            break;
        }
    }
    if (isDuplicate) return;

    const id  = crypto.randomUUID();

    let initialName = 'Pending...';
    const trimmedProvided = (providedFilename && typeof providedFilename === 'string')
        ? providedFilename.replace(/^.*[\\/]/, '').trim()
        : '';
    if (trimmedProvided && trimmedProvided !== '.' && trimmedProvided !== '..') {
        initialName = trimmedProvided;
    } else {
        try {
            if (new URL(url).hostname === 'drive.google.com') initialName = 'Google Drive File';
        } catch (e) {}
    }

    const priority = getNextPriority();

    const task = {
        id,
        url,
        filename:         initialName,
        loaded:           0,
        total:            0,
        status:           'queued',
        startTime:        Date.now(),
        isResumable:      false,
        useCredentials:   false,
        threads:          [],
        speed:            0,
        prevLoaded:       0,
        remainingTime:    -1,
        downloadDuration: 0,
        serverHash:       '-',
        sha256:           '-',
        localCrc32:       '-',
        mime:             '-',
        downloadId:       null,
        retryCount:       0,
        isConnecting:     false,
        priority
    };
    tasks.set(id, task);
    saveState(true);
    broadcast();
    processQueue();

    if (appSettings.showPageNotification) {
        const displayName = (initialName === 'Pending...')
            ? extractSafeFilenameFromUrl(url, 'Pending...')
            : initialName;
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs && tabs[0] && tabs[0].id) {
                chrome.tabs.sendMessage(tabs[0].id, {
                    action: 'show_page_notification', filename: displayName
                }).catch(() => {});
            }
        });
    }
}

async function handleCheckUrl(rawUrl, sendResponse) {
    if (!isValidHttpUrl(rawUrl)) {
        sendResponse({ success: false, error: 'Unsupported URL scheme' });
        return;
    }
    const url = parseGoogleDriveLink(rawUrl.trim());
    if (!isValidHttpUrl(url)) {
        sendResponse({ success: false, error: 'Unsupported URL scheme' });
        return;
    }
    const controller = new AbortController();
    const timeoutId  = setTimeout(() => controller.abort(), 15000);
    try {
        let resp = await fetch(url, { method: 'HEAD', signal: controller.signal });
        if (!resp.ok) {
            try { resp.body?.cancel(); } catch (e) {}
            resp = await fetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal: controller.signal });
        }
        // SECURITY: Removed auto-credential retry to prevent cookie leakage to arbitrary servers
        clearTimeout(timeoutId);
        if (!resp.ok && resp.status !== 206 && resp.status !== 200) {
            try { resp.body?.cancel(); } catch (e) {}
            throw new Error(`HTTP ${resp.status}`);
        }

        let size = 0;
        const cr = resp.headers.get('content-range');
        if (cr) size = parseContentRangeTotal(cr);
        else {
            const parsedCl = parseInt(resp.headers.get('content-length') || '0', 10);
            size = Number.isFinite(parsedCl) && parsedCl > 0 ? parsedCl : 0;
        }

        let name = parseContentDisposition(resp.headers.get('content-disposition'));
        if (!name) {
            name = extractSafeFilenameFromUrl(resp.url || url, 'unknown');
        }

        const etag   = (resp.headers.get('etag') || '-').replace(/['"]/g, '');
        const sha256 = resp.headers.get('x-checksum-sha256')
            || resp.headers.get('x-amz-checksum-sha256') || '-';
        const mime   = resp.headers.get('content-type') || 'unknown';
        try { resp.body?.cancel(); } catch (e) {}

        sendResponse({
            success: true, size, filename: name || 'unknown',
            mime,
            checksum: etag, sha256
        });
        controller.abort();
    } catch (err) {
        clearTimeout(timeoutId);
        controller.abort();
        sendResponse({ success: false });
    }
}

async function getYouTubeCipherPair(playerJsUrl) {
    if (!playerJsUrl || typeof playerJsUrl !== 'string') {
        return { sigCode: null, sigHelperName: null, nCode: null, playerJsText: null, resolvedUrl: null };
    }
    let resolvedUrl = playerJsUrl;
    if (resolvedUrl.startsWith('/')) {
        resolvedUrl = `https://www.youtube.com${resolvedUrl}`;
    }
    try {
        const u = new URL(resolvedUrl);
        if (u.protocol !== 'https:' || u.hostname !== 'www.youtube.com') {
            return { sigCode: null, sigHelperName: null, nCode: null, playerJsText: null, resolvedUrl: null };
        }
    } catch (e) {
        return { sigCode: null, sigHelperName: null, nCode: null, playerJsText: null, resolvedUrl: null };
    }

    if (playerJsCache.has(resolvedUrl)) {
        return playerJsCache.get(resolvedUrl);
    }

    const resp = await fetch(resolvedUrl);
    if (!resp.ok) {
        try { resp.body?.cancel(); } catch (e) {}
        return { sigCode: null, sigHelperName: null, nCode: null, playerJsText: null, resolvedUrl };
    }
    const text = await resp.text();
    const extracted = { ...CzdmYtCipher.extractCipherFunctions(text), playerJsText: text, resolvedUrl };
    if (playerJsCache.size >= 5) {
        playerJsCache.delete(playerJsCache.keys().next().value);
    }
    playerJsCache.set(resolvedUrl, extracted);
    return extracted;
}

const YT_INNERTUBE_CLIENTS = [
    {
        clientName: 'IOS',
        clientVersion: '20.10.4',
        deviceMake: 'Apple',
        deviceModel: 'iPhone16,2',
        osName: 'iPhone',
        osVersion: '18.3.2.22D82',
        hl: 'en',
        gl: 'US'
    },
    {
        clientName: 'ANDROID',
        clientVersion: '20.10.38',
        androidSdkVersion: 35,
        osName: 'Android',
        osVersion: '15',
        hl: 'en',
        gl: 'US'
    }
];

async function resolveInnertubeApiKey(videoId, existingKey) {
    if (existingKey && typeof existingKey === 'string') return existingKey;
    if (!videoId) return null;
    try {
        const resp = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
            credentials: 'omit'
        });
        if (!resp || !resp.ok) return null;
        const html = await resp.text();
        const match = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/);
        return match ? match[1] : null;
    } catch (e) {
        return null;
    }
}

async function fetchInnertubeFallbackStreams(probeData) {
    const videoId = probeData && probeData.videoId;
    if (!videoId || typeof CzdmYtCipher === 'undefined') return null;

    const apiKey = await resolveInnertubeApiKey(videoId, probeData.innertubeApiKey);
    if (!apiKey) return null;

    const endpoint = `https://www.youtube.com/youtubei/v1/player?prettyPrint=false&key=${encodeURIComponent(apiKey)}`;
    const cleanWebFormats = (probeData.formats || []).filter((f) => {
        if (!f || !f.url) return !!(f && (f.signatureCipher || f.cipher));
        try {
            return !new URL(f.url).searchParams.get('n');
        } catch (e) {
            return true;
        }
    });

    for (const client of YT_INNERTUBE_CLIENTS) {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
        try {
            const fetchOpts = {
                method:      'POST',
                credentials: 'omit',
                headers:     { 'Content-Type': 'application/json' },
                body:        JSON.stringify({
                    videoId,
                    contentCheckOk: true,
                    racyCheckOk:    true,
                    context:        { client }
                })
            };
            if (controller) fetchOpts.signal = controller.signal;

            const resp = await fetch(endpoint, fetchOpts);
            if (!resp || !resp.ok) continue;

            const json = await resp.json();
            const status = json && json.playabilityStatus && json.playabilityStatus.status;
            if (status && status !== 'OK') continue;

            const sd = json && json.streamingData;
            if (!sd || !Array.isArray(sd.adaptiveFormats)) continue;

            const candidateAdaptive = sd.adaptiveFormats.filter(f => f && (f.url || f.signatureCipher || f.cipher));
            if (candidateAdaptive.length === 0) continue;

            const candidateFormats = Array.isArray(sd.formats)
                ? sd.formats.filter(f => f && (f.url || f.signatureCipher || f.cipher))
                : [];
            const details = (json && json.videoDetails) || {};

            const finalProbe = {
                ...probeData,
                title:           (probeData.title && probeData.title !== 'YouTube Video')
                    ? probeData.title
                    : (details.title || probeData.title || 'YouTube Video'),
                durationSeconds: Number(probeData.durationSeconds) || Number(details.lengthSeconds) || 0,
                formats:         candidateFormats.length > 0 ? candidateFormats : cleanWebFormats,
                adaptiveFormats: candidateAdaptive
            };
            const paired = CzdmYtCipher.pairYouTubeFormats(finalProbe);
            if (paired.items && paired.items.some(i => i.kind === 'muxed')) {
                return { probeData: finalProbe, paired };
            }
        } catch (e) {
            // Try next Innertube client
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
    return null;
}

async function handleResolveYtStreams(msg, sendResponse) {
    if (typeof CzdmYtCipher === 'undefined') {
        sendResponse({ ok: false, error: 'YouTube cipher helper not loaded' });
        return;
    }
    const probeData = msg.probeData;
    if (!probeData || !probeData.isYouTube) {
        sendResponse({ ok: false, error: probeData?.error || 'Not a YouTube video page' });
        return;
    }
    if (probeData.error) {
        sendResponse({ ok: false, error: probeData.error });
        return;
    }

    let activeProbe = probeData;
    if (typeof msg.tabId === 'number' && msg.tabId >= 0 && activeProbe.videoId) {
        setLruCacheEntry(tabActiveVideo, msg.tabId, activeProbe.videoId, 50);
    }
    let paired = CzdmYtCipher.pairYouTubeFormats(activeProbe);
    let items = paired.items || [];

    if (!items.some(i => i.kind === 'muxed') && activeProbe.videoId) {
        const fallback = await fetchInnertubeFallbackStreams(activeProbe);
        if (fallback) {
            activeProbe = fallback.probeData;
            paired = fallback.paired;
            items = paired.items || [];
        }
    }

    if (items.length === 0) {
        sendResponse({ ok: false, error: 'No playable streams found in streamingData' });
        return;
    }

    // Collect unique non-SABR stream refs and optional SABR control URL needing s/n challenges
    const streamRefs = [];
    const seenRef = new Set();
    const registerRef = (ref) => {
        if (!ref || ref.isSabr || !ref.rawUrl || seenRef.has(ref)) return;
        seenRef.add(ref);
        let nParam = null;
        try {
            nParam = new URL(ref.rawUrl).searchParams.get('n');
        } catch (e) {}
        streamRefs.push({ ref, s: ref.s || null, n: nParam });
    };

    for (const item of items) {
        if (item.requiresMux) {
            registerRef(item.videoStream);
            registerRef(item.audioStream);
        } else {
            registerRef(item.stream);
        }
    }

    const sabrMeta = activeProbe.sabr && activeProbe.sabr.serverAbrStreamingUrl ? { ...activeProbe.sabr } : null;
    let sabrNParam = null;
    if (sabrMeta) {
        try {
            sabrNParam = new URL(sabrMeta.serverAbrStreamingUrl).searchParams.get('n');
        } catch (e) {}
    }

    const needAnyS = streamRefs.some(r => !!r.s);
    const needAnyN = streamRefs.some(r => !!r.n) || !!sabrNParam;
    const needsCipher = needAnyS || needAnyN;

    let warning = null;
    let cipherData = { sigCode: null, sigHelperName: null, nCode: null, playerJsText: null, resolvedUrl: null };

    if (needsCipher && activeProbe.playerJsUrl) {
        try {
            cipherData = await getYouTubeCipherPair(activeProbe.playerJsUrl);
        } catch (e) {
            cipherData = { sigCode: null, sigHelperName: null, nCode: null, playerJsText: null, resolvedUrl: null };
        }
    }

    const canUseRegex = (!needAnyS || !!cipherData.sigCode) && (!needAnyN || !!cipherData.nCode);
    const useEjsSolver = needsCipher && !canUseRegex && !!cipherData.playerJsText;
    const evalMap = new Map();
    const SABR_EVAL_IDX = -1;

    const evalItems = streamRefs
        .filter(r => r.s || r.n)
        .map((r) => ({ index: streamRefs.indexOf(r), s: r.s, n: r.n }));
    if (sabrNParam) {
        evalItems.push({ index: SABR_EVAL_IDX, s: null, n: sabrNParam });
    }

    const needSandboxEval = evalItems.length > 0 && (canUseRegex || useEjsSolver);

    if (needSandboxEval) {
        try {
            await ensureOffscreenDocument('YouTube cipher evaluation');
            const evalPayload = useEjsSolver
                ? {
                    action:      'eval_yt_cipher',
                    useEjs:      true,
                    playerJsUrl: cipherData.resolvedUrl,
                    playerJs:    cipherData.playerJsText,
                    items:       evalItems
                }
                : {
                    action:        'eval_yt_cipher',
                    sigCode:       cipherData.sigCode,
                    sigHelperName: cipherData.sigHelperName,
                    nCode:         cipherData.nCode,
                    items:         evalItems
                };
            const evalRes = await chrome.runtime.sendMessage(evalPayload);
            if (evalRes && evalRes.ok && Array.isArray(evalRes.results)) {
                evalRes.results.forEach(r => evalMap.set(r.index, r));
            } else if (evalRes && evalRes.error) {
                warning = `YouTube cipher evaluation failed (${evalRes.error}); showing direct streams only.`;
            }
        } catch (e) {
            warning = 'Could not evaluate YouTube player cipher; showing direct streams only.';
        }
    }

    const cachedPot = getCachedPot(msg.tabId, activeProbe.videoId);
    let droppedCiphered = false;
    let unpatchedN = false;

    const resolveStreamRef = (ref, idx) => {
        if (!ref || !ref.rawUrl) return null;
        const evalResult = evalMap.get(idx);
        if (ref.s) {
            if (!evalResult || evalResult.sigError || !evalResult.sig || evalResult.sig === ref.s) {
                droppedCiphered = true;
                return null;
            }
        }
        try {
            const u = new URL(ref.rawUrl);
            if (ref.s && evalResult?.sig) {
                u.searchParams.set(ref.sp || 'signature', evalResult.sig);
            }
            const origN = u.searchParams.get('n');
            if (origN) {
                if (evalResult && !evalResult.nError && evalResult.n) {
                    u.searchParams.set('n', evalResult.n);
                } else {
                    unpatchedN = true;
                }
            }
            if (cachedPot && !u.searchParams.get('pot')) {
                u.searchParams.set('pot', cachedPot);
            }
            const finalStr = u.toString();
            if (!isValidHttpUrl(finalStr)) return null;
            return finalStr;
        } catch (e) {
            return null;
        }
    };

    if (sabrMeta && sabrNParam) {
        const sabrEval = evalMap.get(SABR_EVAL_IDX);
        if (sabrEval && !sabrEval.nError && sabrEval.n) {
            try {
                const su = new URL(sabrMeta.serverAbrStreamingUrl);
                su.searchParams.set('n', sabrEval.n);
                sabrMeta.serverAbrStreamingUrl = su.toString();
            } catch (e) {
                unpatchedN = true;
            }
        } else {
            unpatchedN = true;
        }
    }

    const refIndex = new Map(streamRefs.map((entry, idx) => [entry.ref, idx]));
    const resolvedItems = [];

    for (const item of items) {
        if (item.isSabr) {
            resolvedItems.push(item);
            continue;
        }
        if (item.requiresMux) {
            const vUrl = resolveStreamRef(item.videoStream, refIndex.get(item.videoStream));
            const aUrl = resolveStreamRef(item.audioStream, refIndex.get(item.audioStream));
            if (!vUrl || !aUrl) continue;
            resolvedItems.push({
                ...item,
                videoStream: { itag: item.videoStream.itag, url: vUrl },
                audioStream: { itag: item.audioStream.itag, url: aUrl }
            });
        } else {
            const sUrl = resolveStreamRef(item.stream, refIndex.get(item.stream));
            if (!sUrl) continue;
            resolvedItems.push({
                ...item,
                stream: { itag: item.stream.itag, url: sUrl }
            });
        }
    }

    if (!warning) {
        if (droppedCiphered) {
            warning = 'Could not parse YouTube player cipher; showing direct/unencrypted streams only.';
        } else if (unpatchedN) {
            warning = 'Could not resolve YouTube n-transform; download speed may be throttled.';
        }
    }

    if (resolvedItems.length === 0) {
        sendResponse({ ok: false, error: warning || 'No usable YouTube streams could be resolved' });
        return;
    }

    sendResponse({
        ok:              true,
        videoId:         activeProbe.videoId,
        title:           activeProbe.title || 'YouTube Video',
        durationSeconds: activeProbe.durationSeconds || 0,
        sabr:            sabrMeta,
        items:           resolvedItems,
        warning
    });
}

async function queueYouTubeTask(msg) {
    if (!msg || !msg.item || typeof CzdmYtCipher === 'undefined') return;
    const item = msg.item;
    const title = msg.title || 'YouTube Video';
    const filename = sanitizeFilename(
        CzdmYtCipher.buildYouTubeFilename(title, item.qualityLabel, item.outputExt)
    );

    if (item.isSabr && msg.sabr && isValidHttpUrl(msg.sabr.serverAbrStreamingUrl) && msg.sabr.ustreamerConfig) {
        for (const t of tasks.values()) {
            if (t.sabrConfig
                && t.sabrConfig.videoId === msg.videoId
                && t.muxMeta?.itemId === item.id
                && ['queued', 'running', 'assembling', 'paused'].includes(t.status)) {
                return;
            }
        }
        const isMux = !!item.requiresMux;
        const id = crypto.randomUUID();
        const formats = isMux
            ? [item.videoStream?.formatMeta, item.audioStream?.formatMeta].filter(Boolean)
            : [item.stream?.formatMeta].filter(Boolean);
        if (formats.length === 0) return;

        const mime = item.outputExt === 'webm'
            ? (isMux ? 'video/webm' : 'audio/webm')
            : (item.outputExt === 'mkv' ? 'video/x-matroska' : (isMux ? 'video/mp4' : 'audio/mp4'));

        const task = {
            id,
            type:             isMux ? 'yt_muxed' : 'yt_sabr_single',
            url:              msg.sabr.serverAbrStreamingUrl,
            filename,
            loaded:           0,
            total:            item.size || 0,
            status:           'queued',
            startTime:        Date.now(),
            isResumable:      false,
            useCredentials:   false,
            threads:          [],
            speed:            0,
            prevLoaded:       0,
            remainingTime:    -1,
            downloadDuration: 0,
            serverHash:       '-',
            sha256:           '-',
            localCrc32:       '-',
            mime,
            downloadId:       null,
            retryCount:       0,
            isConnecting:     false,
            priority:         getNextPriority(),
            sabrConfig: {
                videoId:               msg.videoId || '',
                tabId:                 typeof msg.tabId === 'number' ? msg.tabId : -1,
                serverAbrStreamingUrl: msg.sabr.serverAbrStreamingUrl,
                ustreamerConfig:       msg.sabr.ustreamerConfig,
                clientVersion:         msg.sabr.clientVersion || '2.20261214.11.00',
                videoItag:             isMux ? item.itag : null,
                audioItag:             isMux ? item.audioItag : item.itag,
                formats
            },
            muxMeta: {
                videoId:      msg.videoId || '',
                itemId:       item.id || '',
                qualityLabel: item.qualityLabel || '',
                codecLabel:   item.codecLabel || '',
                videoExt:     item.videoExt || 'mp4',
                audioExt:     item.audioExt || 'm4a',
                outputExt:    item.outputExt || 'mp4'
            },
            videoStream: isMux ? {
                url: '', finalUrl: '', storageId: `${id}:v`,
                total: 0, loaded: 0, isResumable: false, serverHash: '-', threads: [], complete: false
            } : null,
            audioStream: isMux ? {
                url: '', finalUrl: '', storageId: `${id}:a`,
                total: 0, loaded: 0, isResumable: false, serverHash: '-', threads: [], complete: false
            } : null
        };
        tasks.set(id, task);
        saveState(true);
        broadcast();
        processQueue();
        return;
    }

    if (!item.requiresMux) {
        if (item.stream && isValidHttpUrl(item.stream.url)) {
            await queueDownload(item.stream.url, filename);
        }
        return;
    }

    const vUrl = item.videoStream?.url;
    const aUrl = item.audioStream?.url;
    if (!isValidHttpUrl(vUrl) || !isValidHttpUrl(aUrl)) return;

    for (const t of tasks.values()) {
        if (t.type === 'yt_muxed'
            && t.muxMeta?.videoId === msg.videoId
            && t.muxMeta?.itemId === item.id
            && ['queued', 'running', 'assembling', 'paused'].includes(t.status)) {
            return;
        }
    }

    const id = crypto.randomUUID();
    const task = {
        id,
        type:             'yt_muxed',
        url:              vUrl,
        filename,
        loaded:           0,
        total:            item.size || 0,
        status:           'queued',
        startTime:        Date.now(),
        isResumable:      true,
        useCredentials:   false,
        threads:          [],
        speed:            0,
        prevLoaded:       0,
        remainingTime:    -1,
        downloadDuration: 0,
        serverHash:       '-',
        sha256:           '-',
        localCrc32:       '-',
        mime:             item.outputExt === 'webm' ? 'video/webm' : (item.outputExt === 'mkv' ? 'video/x-matroska' : 'video/mp4'),
        downloadId:       null,
        retryCount:       0,
        isConnecting:     false,
        priority:         getNextPriority(),
        muxMeta: {
            videoId:      msg.videoId || '',
            itemId:       item.id || '',
            qualityLabel: item.qualityLabel || '',
            codecLabel:   item.codecLabel || '',
            videoExt:     item.videoExt || 'mp4',
            audioExt:     item.audioExt || 'm4a',
            outputExt:    item.outputExt || 'mp4'
        },
        videoStream: {
            url:         vUrl,
            finalUrl:    '',
            storageId:   `${id}:v`,
            total:       0,
            loaded:      0,
            isResumable: false,
            serverHash:  '-',
            threads:     [],
            complete:    false
        },
        audioStream: {
            url:         aUrl,
            finalUrl:    '',
            storageId:   `${id}:a`,
            total:       0,
            loaded:      0,
            isResumable: false,
            serverHash:  '-',
            threads:     [],
            complete:    false
        }
    };
    tasks.set(id, task);
    saveState(true);
    broadcast();
    processQueue();
}

async function probeAndInitStream(task, streamObj, signal, maxThreadsAllowed) {
    const targetUrl = streamObj ? streamObj.url : task.url;
    const storageId = streamObj ? streamObj.storageId : task.id;
    const target    = streamObj || task;

    let response = await fetch(targetUrl, {
        method: 'GET', headers: { Range: 'bytes=0-0' }, signal
    });

    if (response.status === 401 || response.status === 403) {
        try { response.body?.cancel(); } catch (e) {}
        if (task.type === 'yt_muxed' && typeof CzdmYtCipher !== 'undefined' && CzdmYtCipher.isStreamUrlExpired(targetUrl)) {
            const err = new Error('YouTube stream URL expired — re-scan video to download');
            err.fatalNoRetry = true;
            throw err;
        }
        throw new Error(`Access Denied (HTTP ${response.status}). Server requires authentication.`);
    } else if (!response.ok && response.status !== 206) {
        try { response.body?.cancel(); } catch (e) {}
        throw new Error(`HTTP Error ${response.status}`);
    }

    const previousTotal = target.total || 0;
    const previousHash  = target.serverHash || '-';

    target.finalUrl    = response.url;
    const cr           = response.headers.get('content-range');
    const cl           = response.headers.get('content-length');
    const parsedCl     = cl ? parseInt(cl, 10) : 0;
    target.total       = cr ? parseContentRangeTotal(cr) : (Number.isFinite(parsedCl) && parsedCl > 0 ? parsedCl : 0);
    target.isResumable = (response.status === 206)
        || (response.headers.get('accept-ranges') === 'bytes') || !!cr;
    target.serverHash  = (response.headers.get('etag') || '-').replace(/['"]/g, '');

    if (!streamObj) {
        task.sha256 = response.headers.get('x-checksum-sha256')
            || response.headers.get('x-amz-checksum-sha256') || '-';
        task.mime   = response.headers.get('content-type') || 'unknown';
        const dispName = parseContentDisposition(response.headers.get('content-disposition'));
        try { response.body?.cancel(); } catch (e) {}

        const cleanDisp = dispName ? dispName.replace(/^.*[\\/]/, '').trim() : '';
        if (cleanDisp && cleanDisp !== '.' && cleanDisp !== '..') {
            task.filename = sanitizeFilename(cleanDisp);
        } else if (!task.filename || task.filename === 'Pending...' || task.filename === 'Google Drive File') {
            task.filename = extractSafeFilenameFromUrl(task.finalUrl || task.url, `file-${task.id}.bin`);
        }
    } else {
        try { response.body?.cancel(); } catch (e) {}
    }

    if (target.threads.length > 0 && (
        (previousTotal > 0 && target.total > 0 && previousTotal !== target.total)
        || (previousHash !== '-' && target.serverHash !== '-' && previousHash !== target.serverHash)
        || (!target.isResumable && target.threads.length > 1)
    )) {
        await cleanupDB(storageId);
        target.threads = [];
        target.loaded  = 0;
        if (!streamObj) task.prevLoaded = 0;
    }

    if (target.threads.length === 0) {
        let hostname = '';
        try { hostname = new URL(target.finalUrl || target.url).hostname; } catch (e) {}
        const effectiveMax = Math.min(
            maxThreadsAllowed,
            hostname ? getEffectiveMaxThreads(hostname) : appSettings.maxThreads
        );

        let optimalThreads = 1;
        if (target.isResumable && target.total > 0) {
            if      (target.total > 100 * 1024 * 1024) optimalThreads = 8;
            else if (target.total >  50 * 1024 * 1024) optimalThreads = 6;
            else if (target.total >  10 * 1024 * 1024) optimalThreads = 4;
        }
        optimalThreads = Math.max(1, Math.min(optimalThreads, effectiveMax));

        const partSize = target.total > 0 ? Math.floor(target.total / optimalThreads) : 0;
        for (let i = 0; i < optimalThreads; i++) {
            const start = i * partSize;
            const end   = (i === optimalThreads - 1)
                ? (target.total > 0 ? target.total - 1 : 0)
                : (start + partSize - 1);
            target.threads.push({ index: i, start, end, current: start, flushed: start, complete: false });
        }
    } else if (!target.isResumable && target.threads.length <= 1) {
        await cleanupDB(storageId);
        target.loaded  = 0;
        if (!streamObj) task.prevLoaded = 0;
        target.threads = [{
            index: 0, start: 0, end: target.total > 0 ? target.total - 1 : 0,
            current: 0, flushed: 0, complete: false
        }];
    } else if (target.threads.length > 1) {
        target.isResumable = true;
    }
}

async function ensureSabrPoToken(tabId, videoId, sabrUrl, signal) {
    const existing = getCachedSabrSession(tabId, videoId, sabrUrl, 0);
    if (existing) return existing;

    if (typeof tabId !== 'number' || tabId < 0 || !chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
        const err = new Error('Play the YouTube video briefly (~1s) in Chrome so CzDM can capture its stream token, then retry.');
        err.fatalNoRetry = true;
        throw err;
    }

    const nudgeStartedAt = Date.now();
    let nudgeState = { nudged: false, wasMuted: false };
    try {
        const res = await chrome.scripting.executeScript({
            target: { tabId },
            world:  'MAIN',
            func:   () => {
                try {
                    const p = document.getElementById('movie_player');
                    if (p && typeof p.playVideo === 'function') {
                        const st = typeof p.getPlayerState === 'function' ? p.getPlayerState() : -1;
                        if (st !== 1 && st !== 3) {
                            const wasMuted = typeof p.isMuted === 'function' ? !!p.isMuted() : false;
                            if (!wasMuted && typeof p.mute === 'function') p.mute();
                            p.playVideo();
                            return { nudged: true, wasMuted };
                        }
                    }
                } catch (e) {}
                return { nudged: false, wasMuted: false };
            }
        });
        if (res && res[0] && res[0].result) nudgeState = res[0].result;
    } catch (e) {}

    try {
        const deadline = Date.now() + 3800;
        while (Date.now() < deadline) {
            if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
            const hit = getCachedSabrSession(tabId, videoId, sabrUrl, nudgeStartedAt);
            if (hit) return hit;
            await new Promise(r => setTimeout(r, 150));
        }
    } finally {
        if (nudgeState.nudged) {
            chrome.scripting.executeScript({
                target: { tabId },
                world:  'MAIN',
                args:   [nudgeState.wasMuted],
                func:   (prevMuted) => {
                    try {
                        const p = document.getElementById('movie_player');
                        if (p) {
                            if (typeof p.pauseVideo === 'function') p.pauseVideo();
                            if (!prevMuted && typeof p.unMute === 'function') p.unMute();
                        }
                    } catch (e) {}
                }
            }).catch(() => {});
        }
    }

    const finalHit = getCachedSabrSession(tabId, videoId, sabrUrl, 0);
    if (finalHit) return finalHit;
    const err = new Error('Play the YouTube video briefly (~1s) in Chrome so CzDM can capture its stream token, then retry.');
    err.fatalNoRetry = true;
    throw err;
}

async function pipeSabrTrackToDB(stream, storageId, streamObj, task, signal, opts = {}) {
    const reader = stream.getReader();
    const allowDrain = opts.allowDrain || (() => false);
    const onFirstWrite = opts.onFirstWrite || null;
    let streamPos = opts.startPos || 0;
    let bytesInBuffer = 0;
    let chunksArray = [];
    let lastBroadcastTime = Date.now();
    let wroteAny = false;

    const markWriting = () => {
        if (!wroteAny) {
            wroteAny = true;
            if (onFirstWrite) onFirstWrite();
        }
    };

    try {
        while (true) {
            if (signal.aborted && !allowDrain()) throw new DOMException('Aborted', 'AbortError');
            const { done, value } = await reader.read();
            if (done) break;
            if (signal.aborted && !allowDrain()) throw new DOMException('Aborted', 'AbortError');

            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
            const len = chunk.byteLength;
            if (len > 0) {
                if (streamObj) streamObj.loaded += len;
                task.loaded += len;
                if (task.total > 0 && task.loaded > task.total) {
                    task.total = task.loaded;
                }
                chunksArray.push(chunk);
                bytesInBuffer += len;
                if (!signal.aborted) {
                    await bwThrottle.check(len, signal);
                }
            }

            if (Date.now() - lastBroadcastTime > 500) {
                broadcast();
                lastBroadcastTime = Date.now();
            }

            if (bytesInBuffer >= CHUNK_SIZE) {
                markWriting();
                await flushBufferToDB(storageId, chunksArray, bytesInBuffer, streamPos);
                streamPos += bytesInBuffer;
                chunksArray = [];
                bytesInBuffer = 0;
                throttledSave();
            }
        }

        if (bytesInBuffer > 0) {
            markWriting();
            await flushBufferToDB(storageId, chunksArray, bytesInBuffer, streamPos);
            streamPos += bytesInBuffer;
            chunksArray = [];
            bytesInBuffer = 0;
        }
        if (streamObj) {
            streamObj.loaded = streamPos;
            if (!signal.aborted) {
                streamObj.total = streamPos;
                streamObj.complete = true;
            }
        }
        return streamPos;
    } catch (err) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        throw err;
    } finally {
        try {
            const p = reader.cancel();
            if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (e) {}
    }
}

function isValidSabrSnapshot(snap, isMux) {
    if (!snap || !Array.isArray(snap.tracks)) return false;
    if (snap.tracks.length < (isMux ? 2 : 1)) return false;
    return snap.tracks.every(t =>
        t && t.bufferedRangeSummary && Array.isArray(t.trackedSegments) && t.trackedSegments.length > 0
    );
}

function hasValidSabrResume(task, cfg) {
    const r = task.sabrResume;
    if (!r) return false;
    const isMux = task.type === 'yt_muxed';
    if (!isValidSabrSnapshot(r.snapshot, isMux)) return false;
    if (r.serverAbrStreamingUrl && r.serverAbrStreamingUrl !== cfg.serverAbrStreamingUrl) return false;
    if (typeof r.audioPos !== 'number' || r.audioPos < 0) return false;
    if (isMux && (typeof r.videoPos !== 'number' || r.videoPos < 0)) return false;
    return true;
}

async function runSabrDownloadTask(task, masterController) {
    if (typeof CzdmSabr === 'undefined' || !CzdmSabr.SabrStream) {
        const err = new Error('SABR stream engine not loaded');
        err.fatalNoRetry = true;
        throw err;
    }
    const cfg = task.sabrConfig;
    if (typeof CzdmYtCipher !== 'undefined' && CzdmYtCipher.isStreamUrlExpired(cfg.serverAbrStreamingUrl)) {
        const err = new Error('YouTube stream URL expired — re-scan video to download');
        err.fatalNoRetry = true;
        throw err;
    }

    const prevDrain = sabrDrainPromises.get(task.id);
    if (prevDrain) {
        await prevDrain.catch(() => {});
    }
    if (masterController.signal.aborted) throw new DOMException('Aborted', 'AbortError');

    const session = await ensureSabrPoToken(cfg.tabId, cfg.videoId, cfg.serverAbrStreamingUrl, masterController.signal);
    if (masterController.signal.aborted) throw new DOMException('Aborted', 'AbortError');

    let drainResolve = null;
    const drainPromise = new Promise(resolve => { drainResolve = resolve; });
    sabrDrainPromises.set(task.id, drainPromise);

    const isMux = task.type === 'yt_muxed';
    const resume = hasValidSabrResume(task, cfg) ? task.sabrResume : null;
    let startVideoPos = 0;
    let startAudioPos = 0;

    if (resume) {
        startVideoPos = isMux ? (resume.videoPos || 0) : 0;
        startAudioPos = resume.audioPos || 0;
        task.loaded = isMux ? (startVideoPos + startAudioPos) : startAudioPos;
        task.prevLoaded = task.loaded;
        if (task.videoStream) { task.videoStream.loaded = startVideoPos; task.videoStream.complete = false; }
        if (task.audioStream) { task.audioStream.loaded = startAudioPos; task.audioStream.complete = false; }
    } else {
        task.sabrResume = null;
        await cleanupDB(task.id);
        task.loaded = 0;
        task.prevLoaded = 0;
        if (task.videoStream) { task.videoStream.loaded = 0; task.videoStream.total = 0; task.videoStream.complete = false; }
        if (task.audioStream) { task.audioStream.loaded = 0; task.audioStream.total = 0; task.audioStream.complete = false; }
    }

    const sabrFormats = cfg.formats.map(f => CzdmSabr.buildSabrFormat(f));
    const clientInfo = session.clientInfo
        ? { ...session.clientInfo }
        : { clientName: 1, clientVersion: cfg.clientVersion || '2.20261214.11.00', osName: 'Windows', osVersion: '10.0', hl: 'en_US' };

    const sabr = new CzdmSabr.SabrStream({
        videoId:                    cfg.videoId,
        fetchFunction:              (input, init) => fetch(input, { ...init, credentials: 'omit' }),
        serverAbrStreamingUrl:      cfg.serverAbrStreamingUrl,
        videoPlaybackUstreamerConfig: cfg.ustreamerConfig,
        formats:                    sabrFormats,
        clientInfo,
        poToken:                    session.poTokenB64
    });

    let fatalSabrError = null;
    let pauseRequested = false;
    let hardAborted = false;
    let finishedCleanly = false;
    let pauseSnapshot = null;
    let pauseFallbackTimer = null;
    let invalidatedOldResume = false;

    const invalidateOldResumeOnce = () => {
        if (!invalidatedOldResume) {
            invalidatedOldResume = true;
            if (task.sabrResume) {
                task.sabrResume = null;
                saveState(true);
            }
        }
    };

    const triggerHardAbort = () => {
        hardAborted = true;
        if (pauseFallbackTimer) {
            clearTimeout(pauseFallbackTimer);
            pauseFallbackTimer = null;
        }
        sabr.abort().catch(() => {});
    };

    const onAbort = () => {
        if (task.status === 'paused' && tasks.has(task.id)) {
            pauseRequested = true;
            sabr.shouldStop = true;
            pauseFallbackTimer = setTimeout(triggerHardAbort, 6000);
        } else {
            triggerHardAbort();
        }
    };

    sabrHardAborters.set(task.id, triggerHardAbort);
    masterController.signal.addEventListener('abort', onAbort, { once: true });

    sabr.on('streamProtectionStatusUpdate', (sps) => {
        if (masterController.signal.aborted) return;
        if (sps && sps.status === 3 && !fatalSabrError) {
            fatalSabrError = new Error('YouTube stream protection rejected token — refresh YouTube tab, play briefly, and retry');
            fatalSabrError.fatalNoRetry = true;
            triggerHardAbort();
        }
    });
    sabr.on('error', (err) => {
        if (masterController.signal.aborted) return;
        if (!fatalSabrError) {
            fatalSabrError = err instanceof Error ? err : new Error(String(err || 'SABR stream error'));
        }
    });
    sabr.on('finish', () => {
        finishedCleanly = true;
        if (pauseFallbackTimer) {
            clearTimeout(pauseFallbackTimer);
            pauseFallbackTimer = null;
        }
        if (pauseRequested && !hardAborted && sabr.trackCollection && sabr.runtime) {
            try {
                const rawSnap = {
                    playerTimeMs: sabr.runtime.playerTimeMs,
                    tracks: sabr.trackCollection.snapshot()
                };
                pauseSnapshot = JSON.parse(JSON.stringify(rawSnap));
            } catch (e) {
                pauseSnapshot = null;
            }
        }
    });

    try {
        const trackMode = (CzdmSabr.EnabledTrackTypes && isMux)
            ? CzdmSabr.EnabledTrackTypes.VIDEO_AND_AUDIO
            : (CzdmSabr.EnabledTrackTypes ? CzdmSabr.EnabledTrackTypes.AUDIO_ONLY : 1);

        const startOpts = isMux
            ? { videoFormat: cfg.videoItag, audioFormat: cfg.audioItag, enabledTrackTypes: trackMode }
            : { audioFormat: cfg.audioItag, enabledTrackTypes: trackMode };
        if (resume) startOpts.snapshot = resume.snapshot;

        const started = sabr.start(startOpts);

        task.isConnecting = false;
        saveState(true);
        broadcast();

        const pipeOpts = (startPos) => ({
            startPos,
            allowDrain: () => pauseRequested && !hardAborted,
            onFirstWrite: invalidateOldResumeOnce
        });

        let vPos = 0;
        let aPos = 0;
        if (isMux) {
            [vPos, aPos] = await Promise.all([
                pipeSabrTrackToDB(started.videoStream, `${task.id}:v`, task.videoStream, task, masterController.signal, pipeOpts(startVideoPos)),
                pipeSabrTrackToDB(started.audioStream, `${task.id}:a`, task.audioStream, task, masterController.signal, pipeOpts(startAudioPos))
            ]);
        } else {
            aPos = await pipeSabrTrackToDB(started.audioStream, task.id, null, task, masterController.signal, pipeOpts(startAudioPos));
        }

        if (pauseRequested && !hardAborted) {
            if (isValidSabrSnapshot(pauseSnapshot, isMux)) {
                const savedLoaded = isMux ? (vPos + aPos) : aPos;
                task.sabrResume = {
                    snapshot:              pauseSnapshot,
                    videoPos:              isMux ? vPos : 0,
                    audioPos:              aPos,
                    loaded:                savedLoaded,
                    total:                 task.total,
                    serverAbrStreamingUrl: cfg.serverAbrStreamingUrl
                };
                task.loaded = savedLoaded;
                task.prevLoaded = savedLoaded;
                if (task.videoStream) task.videoStream.loaded = isMux ? vPos : 0;
                if (task.audioStream) task.audioStream.loaded = aPos;
            } else if (invalidatedOldResume) {
                task.sabrResume = null;
            }
            saveState(true);
            broadcast();
            throw new DOMException('Aborted', 'AbortError');
        }

        if (masterController.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (fatalSabrError) throw fatalSabrError;
        task.sabrResume = null;
        task.total = isMux ? (vPos + aPos) : aPos;
        task.loaded = task.total;
    } catch (err) {
        if (masterController.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (fatalSabrError) throw fatalSabrError;
        throw err;
    } finally {
        if (pauseFallbackTimer) {
            clearTimeout(pauseFallbackTimer);
            pauseFallbackTimer = null;
        }
        masterController.signal.removeEventListener('abort', onAbort);
        if (sabrHardAborters.get(task.id) === triggerHardAbort) {
            sabrHardAborters.delete(task.id);
        }
        if (!finishedCleanly) {
            sabr.abort().catch(() => {});
        }
        if (drainResolve) drainResolve();
        if (sabrDrainPromises.get(task.id) === drainPromise) {
            sabrDrainPromises.delete(task.id);
        }
    }
}

async function startDownload(task) {
    task.status       = 'running';
    task.isConnecting = true;
    task.errorMessage = '';

    const masterController = new AbortController();
    activeControllers.set(task.id, masterController);

    saveState(true);
    broadcast();

    try {
        if (!db) await initDB();
        if (masterController.signal.aborted) throw new DOMException('Aborted', 'AbortError');

        if (task.sabrConfig) {
            await runSabrDownloadTask(task, masterController);
            if (masterController.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            if (task.status === 'running') triggerAssembly(task);
            return;
        }

        const isYtMux = task.type === 'yt_muxed' && task.videoStream && task.audioStream;
        if (isYtMux) {
            if (typeof CzdmYtCipher !== 'undefined' && (
                CzdmYtCipher.isStreamUrlExpired(task.videoStream.url)
                || CzdmYtCipher.isStreamUrlExpired(task.audioStream.url)
            )) {
                const err = new Error('YouTube stream URL expired — re-scan video to download');
                err.fatalNoRetry = true;
                throw err;
            }
            const videoMax = Math.max(1, appSettings.maxThreads - 1);
            await Promise.all([
                probeAndInitStream(task, task.videoStream, masterController.signal, videoMax),
                probeAndInitStream(task, task.audioStream, masterController.signal, 1)
            ]);
            task.isConnecting = false;
            task.total  = (task.videoStream.total || 0) + (task.audioStream.total || 0);
            task.loaded = (task.videoStream.loaded || 0) + (task.audioStream.loaded || 0);
        } else {
            await probeAndInitStream(task, null, masterController.signal, appSettings.maxThreads);
            task.isConnecting = false;
        }

        if (masterController.signal.aborted) throw new DOMException('Aborted', 'AbortError');

        saveState(true);
        broadcast();

        await new Promise((resolve, reject) => {
            const onAbort = () => {
                task.checkCompletion = null;
                task.handleError = null;
                reject(new DOMException('Aborted', 'AbortError'));
            };
            if (masterController.signal.aborted) {
                onAbort();
                return;
            }
            masterController.signal.addEventListener('abort', onAbort, { once: true });

            const allThreadsDone = () => isYtMux
                ? (task.videoStream.threads.every(t => t.complete) && task.audioStream.threads.every(t => t.complete))
                : task.threads.every(t => t.complete);

            task.checkCompletion = () => {
                if (masterController.signal.aborted) return;
                if (allThreadsDone()) {
                    masterController.signal.removeEventListener('abort', onAbort);
                    task.checkCompletion = null;
                    task.handleError = null;
                    resolve();
                }
            };
            task.handleError = (e) => {
                masterController.signal.removeEventListener('abort', onAbort);
                task.checkCompletion = null;
                task.handleError = null;
                reject(e);
            };

            const launchList = [];
            if (isYtMux) {
                task.videoStream.threads.filter(t => !t.complete).forEach(t => launchList.push({ th: t, stream: task.videoStream }));
                task.audioStream.threads.filter(t => !t.complete).forEach(t => launchList.push({ th: t, stream: task.audioStream }));
            } else {
                task.threads.filter(t => !t.complete).forEach(t => launchList.push({ th: t, stream: null }));
            }

            if (launchList.length === 0) {
                task.checkCompletion();
            } else {
                launchList.forEach(({ th, stream }) => {
                    downloadThread(task, th, masterController.signal, stream).catch(e => {
                        if (e.name !== 'AbortError') task.handleError?.(e);
                    });
                });
            }
        });

        if (masterController.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (task.status === 'running') triggerAssembly(task);

    } catch (e) {
        const currentController = activeControllers.get(task.id);
        if (currentController && currentController !== masterController) {
            return;
        }
        task.isConnecting = false;
        task.checkCompletion = null;
        task.handleError = null;
        const isAbort = (e && e.name === 'AbortError')
            || masterController.signal.aborted
            || task.status === 'paused'
            || !tasks.has(task.id);
        if (!isAbort) {
            masterController.abort();
            const maxRetries = e.fatalNoRetry ? 0 : (appSettings.maxRetries ?? 3);
            if (task.retryCount < maxRetries) {
                task.retryCount++;
                const delay = Math.pow(2, task.retryCount) * 1000;
                task.status     = 'queued';
                // FIX(BUG-02): Use retryAfter timestamp instead of setTimeout.
                // Service worker may be terminated before setTimeout fires.
                // broadcastLoop (1s) and keepalive alarm (30s) will trigger processQueue()
                // which checks retryAfter before starting the task.
                task.retryAfter = Date.now() + delay;
                if (activeControllers.get(task.id) === masterController) activeControllers.delete(task.id);
                saveState(true);
                broadcast();
                // FIX(BUG-05): Correct retry numbering
                notifyUser('CzDM - Retrying Download',
                    `${task.filename} — Retry ${task.retryCount} of ${maxRetries}`);
                return;
            }
            task.status = 'error';
            task.errorMessage = e && e.message ? e.message : 'Download failed';
            // FIX(P2-BUG-08): Extract filename from URL if task failed before headers
            if (task.filename === 'Pending...' || task.filename === 'Google Drive File') {
                task.filename = extractSafeFilenameFromUrl(task.url, task.filename);
            }
            addToHistory(task);
        }
        if (activeControllers.get(task.id) === masterController) activeControllers.delete(task.id);
        saveState(true);
        broadcast();
        processQueue();
        if (!isAbort) notifyUser('CzDM - Download Failed', task.errorMessage || task.filename);
    }
}

async function downloadThread(task, threadInfo, signal, streamObj = null) {
    const target      = streamObj || task;
    const storageId   = streamObj ? streamObj.storageId : task.id;
    const downloadUrl = target.finalUrl || target.url;
    let offset = (typeof threadInfo.flushed === 'number') ? threadInfo.flushed : threadInfo.current;
    threadInfo.current = offset;
    threadInfo.flushed = offset;
    let streamPos = offset;

    const recomputeLoaded = () => {
        if (streamObj) {
            streamObj.loaded = streamObj.threads.reduce((sum, t) => sum + Math.max(0, t.current - t.start), 0);
            task.loaded = (task.videoStream?.loaded || 0) + (task.audioStream?.loaded || 0);
        } else {
            task.loaded = task.threads.reduce((sum, t) => sum + Math.max(0, t.current - t.start), 0);
        }
    };

    if (!target.isResumable && offset > 0) {
        offset = streamPos = threadInfo.current = threadInfo.flushed = 0;
        recomputeLoaded();
        await cleanupDB(storageId);
    }

    const headers = {};
    if (target.isResumable || target.total > 0) {
        const endRange = (threadInfo.end > 0 && threadInfo.end >= offset) ? threadInfo.end : '';
        headers['Range'] = `bytes=${offset}-${endRange}`;
    }
    const options = { headers, signal };

    let bytesInBuffer = 0;
    let chunksArray   = [];

    try {
        const resp = await fetch(downloadUrl, options);
        if (!resp.ok && resp.status !== 206 && resp.status !== 200) {
            try { resp.body?.cancel(); } catch (e) {}
            if (resp.status === 403 && task.type === 'yt_muxed'
                && typeof CzdmYtCipher !== 'undefined' && CzdmYtCipher.isStreamUrlExpired(downloadUrl)) {
                const err = new Error('YouTube stream URL expired — re-scan video to download');
                err.fatalNoRetry = true;
                throw err;
            }
            throw new Error(`HTTP ${resp.status}`);
        }

        if (offset > 0 && resp.status === 200) {
            if (target.threads.length > 1) {
                try { resp.body?.cancel(); } catch (e) {}
                throw new Error('Server no longer supports multi-threading. Please restart download.');
            }
            // FIX(BUG-04): Recompute task.loaded from thread states to prevent underflow
            offset = streamPos = threadInfo.current = threadInfo.flushed = threadInfo.start;
            recomputeLoaded();
            await cleanupDB(storageId);
        }

        const reader          = resp.body.getReader();
        let lastBroadcastTime = Date.now();

        while (true) {
            if (signal.aborted) break;
            const { done, value } = await reader.read();
            if (done || signal.aborted) break;

            let chunk        = value;
            let isDynamicEnd = false;

            if (target.isResumable && threadInfo.end > 0
                && (threadInfo.current + chunk.length > threadInfo.end + 1)) {
                const allowed = (threadInfo.end + 1) - threadInfo.current;
                chunk = allowed > 0 ? chunk.slice(0, allowed) : new Uint8Array(0);
                isDynamicEnd = true;
            }

            const len = chunk.length;
            if (len > 0) {
                threadInfo.current += len;
                if (streamObj) streamObj.loaded += len;
                task.loaded        += len;
                chunksArray.push(chunk);
                bytesInBuffer      += len;
                await bwThrottle.check(len, signal);
            }

            if (Date.now() - lastBroadcastTime > 500) {
                broadcast();
                lastBroadcastTime = Date.now();
            }

            if (bytesInBuffer >= CHUNK_SIZE) {
                await flushBufferToDB(storageId, chunksArray, bytesInBuffer, streamPos);
                streamPos         += bytesInBuffer;
                threadInfo.flushed = streamPos;
                chunksArray        = [];
                bytesInBuffer      = 0;
                throttledSave();
            }

            if (isDynamicEnd) { try { reader.cancel(); } catch (e) {} break; }
        }

        if (signal.aborted) {
            chunksArray        = [];
            bytesInBuffer      = 0;
            threadInfo.current = threadInfo.flushed;
            recomputeLoaded();
            throw new DOMException('Aborted', 'AbortError');
        }

        if (bytesInBuffer > 0) {
            await flushBufferToDB(storageId, chunksArray, bytesInBuffer, streamPos);
            streamPos         += bytesInBuffer;
            threadInfo.flushed = streamPos;
            chunksArray        = [];
            bytesInBuffer      = 0;
        }

        if (target.isResumable && target.total > 0 && threadInfo.end >= threadInfo.start
            && threadInfo.flushed < threadInfo.end + 1) {
            throw new Error('Unexpected EOF: range incomplete');
        }
        if (!target.isResumable && target.total > 0 && threadInfo.flushed < target.total) {
            throw new Error('Unexpected EOF: stream truncated');
        }
        if (!target.isResumable && target.total === 0) {
            target.total = threadInfo.flushed;
            if (streamObj) {
                task.total = (task.videoStream?.total || 0) + (task.audioStream?.total || 0);
            }
        }

        threadInfo.complete = true;
        saveState(false);
        spawnNewThreadIfNeeded(task, signal, streamObj);
        task.checkCompletion?.();

    } catch (e) {
        threadInfo.current = threadInfo.flushed;
        // FIX: Recompute task.loaded from thread state to prevent underflow/corruption
        recomputeLoaded();
        if (e.name === 'AbortError') broadcast();
        throw e;
    }
}

function spawnNewThreadIfNeeded(task, signal, streamObj = null) {
    const target = streamObj || task;
    if (!target.isResumable || target.total <= 0) return;
    if (streamObj && streamObj === task.audioStream) return;

    let hostname = '';
    try { hostname = new URL(target.finalUrl || target.url).hostname; } catch (e) {}
    const baseMax       = hostname ? getEffectiveMaxThreads(hostname) : appSettings.maxThreads;
    const effectiveMax  = (task.type === 'yt_muxed') ? Math.max(1, baseMax - 1) : baseMax;
    const activeThreads = target.threads.filter(t => !t.complete).length;

    if (activeThreads >= effectiveMax || activeThreads === 0) return;

    let largestRemaining = 0, targetThread = null;
    target.threads.forEach(t => {
        if (!t.complete) {
            const remain = t.end - t.current;
            if (remain > largestRemaining) { largestRemaining = remain; targetThread = t; }
        }
    });

    const MIN_SPLIT = 1024 * 1024 * 2;
    if (largestRemaining > MIN_SPLIT && targetThread) {
        const mid    = targetThread.current + Math.floor(largestRemaining / 2);
        const oldEnd = targetThread.end;
        targetThread.end = mid - 1;
        const newThread  = { index: target.threads.length, start: mid, end: oldEnd, current: mid, flushed: mid, complete: false };
        target.threads.push(newThread);
        target.threads.sort((a, b) => a.start - b.start);
        saveState(true);
        broadcast();
        downloadThread(task, newThread, signal, streamObj).catch(e => {
            if (e.name !== 'AbortError' && task.handleError) task.handleError(e);
        });
    }
}

async function flushBufferToDB(taskId, chunksArray, totalSize, offsetKey) {
    const combined = new Uint8Array(totalSize);
    let pos = 0;
    for (const val of chunksArray) { combined.set(val, pos); pos += val.length; }
    await saveChunk(taskId, offsetKey, combined.buffer);
}

function saveChunk(taskId, offset, data) {
    return new Promise((resolve, reject) => {
        if (!db) return reject(new Error('Database not initialized'));
        try {
            const tx = db.transaction(['chunks'], 'readwrite');
            tx.objectStore('chunks').put({ taskId, offset, data });
            tx.oncomplete = () => resolve();
            tx.onerror    = (e) => reject(tx.error || e);
            tx.onabort    = (e) => reject(tx.error || e || new Error('Transaction aborted'));
        } catch (e) {
            reject(e);
        }
    });
}

function cleanupDB(taskId) {
    return new Promise((resolve) => {
        if (!db || !taskId) return resolve();
        try {
            const tx    = db.transaction(['chunks'], 'readwrite');
            const store = tx.objectStore('chunks');
            tx.oncomplete = () => resolve();
            tx.onerror    = () => resolve();
            tx.onabort    = () => resolve();
            const keysToDelete = /:(v|a)$/.test(taskId)
                ? [taskId]
                : [taskId, `${taskId}:v`, `${taskId}:a`];
            for (const key of keysToDelete) {
                store.delete(IDBKeyRange.bound([key, 0], [key, Infinity]));
            }
        } catch (e) {
            resolve();
        }
    });
}

function cancelTask(id) {
    if (sabrHardAborters.has(id)) {
        sabrHardAborters.get(id)();
        sabrHardAborters.delete(id);
    }
    if (activeControllers.has(id)) {
        activeControllers.get(id).abort();
        activeControllers.delete(id);
    }
    const existing = tasks.get(id);
    const blobToRevoke = existing?.blobUrl || null;
    assemblyQueue = assemblyQueue.filter(qId => qId !== id);

    if (tasks.has(id)) {
        tasks.delete(id);
        if (activeAssemblyTaskId === id) {
            cancelledAssemblyIds.add(id);
        } else {
            cleanupTaskStorage(id, blobToRevoke);
        }
        saveState(true);
        broadcast();
        processQueue();
    }
}

// FIX(BUG-03): Serialized assembly queue to prevent offscreen document race condition.
// Multiple concurrent triggerAssembly() calls would race on chrome.offscreen.hasDocument()
// and one createDocument() would fail since MV3 allows only one offscreen document.
function triggerAssembly(task) {
    if (assemblyQueue.includes(task.id) || activeAssemblyTaskId === task.id) return;
    task.status = 'assembling';
    saveState(true);
    broadcast();
    assemblyQueue.push(task.id);
    processAssemblyQueue();
}

async function recoverStuckAssemblyIfOffscreenGone() {
    if (!isAssembling || !assemblyDispatched || !activeAssemblyTaskId) return;
    try {
        if (await chrome.offscreen.hasDocument()) return;
    } catch (e) {
        return;
    }
    if (!isAssembling || !assemblyDispatched || !activeAssemblyTaskId) return;

    const failedId = activeAssemblyTaskId;
    assemblyQueue = assemblyQueue.filter(id => id !== failedId);
    activeAssemblyTaskId = null;
    assemblyDispatched = false;
    isAssembling = false;

    if (cancelledAssemblyIds.has(failedId)) {
        cancelledAssemblyIds.delete(failedId);
        cleanupTaskStorage(failedId);
    } else {
        const task = tasks.get(failedId);
        if (task) {
            task.status = 'error';
            task.errorMessage = 'Offscreen assembler closed unexpectedly (possible WASM out-of-memory)';
            addToHistory(task);
            saveState(true);
            broadcast();
            processQueue();
            cleanupDB(failedId);
            notifyUser('CzDM - Assembly Failed', `${task.filename}: ${task.errorMessage}`);
        }
    }
    processAssemblyQueue();
}

async function processAssemblyQueue() {
    if (isAssembling || assemblyQueue.length === 0) return;
    isAssembling = true;
    assemblyDispatched = false;
    const taskId = assemblyQueue[0];
    const task = tasks.get(taskId);
    if (!task || cancelledAssemblyIds.has(taskId)) {
        cancelledAssemblyIds.delete(taskId);
        assemblyQueue.shift();
        isAssembling = false;
        processAssemblyQueue();
        return;
    }
    activeAssemblyTaskId = task.id;
    try {
        await ensureOffscreenDocument(task.type === 'yt_muxed' ? 'Mux YouTube media' : 'Assembly large file');
        if (task.type === 'yt_muxed' && task.muxMeta) {
            await chrome.runtime.sendMessage({
                action:    'assemble_yt_mux',
                taskId:    task.id,
                filename:  task.filename,
                videoExt:  task.muxMeta.videoExt,
                audioExt:  task.muxMeta.audioExt,
                outputExt: task.muxMeta.outputExt
            });
        } else {
            await chrome.runtime.sendMessage({
                action: 'assemble_file',
                taskId: task.id,
                filename: task.filename
            });
        }
        if (activeAssemblyTaskId === task.id && isAssembling) {
            assemblyDispatched = true;
        }
    } catch (e) {
        assemblyQueue = assemblyQueue.filter(id => id !== task.id);
        if (activeAssemblyTaskId === task.id) activeAssemblyTaskId = null;
        assemblyDispatched = false;
        isAssembling = false;
        if (cancelledAssemblyIds.has(task.id)) {
            cancelledAssemblyIds.delete(task.id);
            cleanupTaskStorage(task.id);
        } else if (tasks.has(task.id)) {
            task.status = 'error';
            task.errorMessage = (e && e.message) ? e.message : 'Assembly failed';
            addToHistory(task);
            saveState(true); broadcast(); processQueue();
            notifyUser('CzDM - Assembly Failed', `${task.filename}: ${task.errorMessage}`);
        }
        processAssemblyQueue();
    }
}

function handleAssemblyReport(msg) {
    // FIX(BUG-03): Dequeue completed assembly and unlock for next
    assemblyQueue = assemblyQueue.filter(id => id !== msg.taskId);
    if (activeAssemblyTaskId === msg.taskId) activeAssemblyTaskId = null;
    assemblyDispatched = false;
    isAssembling = false;

    if (cancelledAssemblyIds.has(msg.taskId)) {
        cancelledAssemblyIds.delete(msg.taskId);
        cleanupTaskStorage(msg.taskId, msg.blobUrl || null);
        processAssemblyQueue();
        return;
    }

    const task = tasks.get(msg.taskId);
    if (!task) {
        cleanupTaskStorage(msg.taskId, msg.blobUrl || null);
        processAssemblyQueue();
        return;
    }

    if (msg.success && msg.blobUrl) {
        task.localCrc32 = msg.crc32 || '-';
        task.blobUrl    = msg.blobUrl;
        chrome.downloads.download({
            url: msg.blobUrl, filename: sanitizeFilename(task.filename),
            saveAs: appSettings.downloadLocation === 'custom'
        }, (downloadId) => {
            const hasError = !!chrome.runtime.lastError || !downloadId;
            if (hasError) {
                task.status  = 'error';
                task.errorMessage = chrome.runtime.lastError?.message || 'Save failed';
                task.blobUrl = null;
                saveState(true); broadcast(); processQueue();
                addToHistory(task);
                cleanupOpfsAndBlob(msg.taskId, msg.blobUrl, 'Cleanup failed download storage');
                notifyUser('CzDM - Save Failed', `${task.filename}: ${task.errorMessage}`);
            } else {
                task.downloadId = downloadId;
                task.status     = 'completed';
                task.finalUrl   = '';
                task.url        = sanitizeUrlForHistory(task.url);
                if (task.videoStream) {
                    task.videoStream.url = '';
                    task.videoStream.finalUrl = '';
                }
                if (task.audioStream) {
                    task.audioStream.url = '';
                    task.audioStream.finalUrl = '';
                }
                if (task.sabrConfig) {
                    task.sabrConfig = null;
                }
                if (task.sabrResume) {
                    task.sabrResume = null;
                }
                saveState(true); broadcast(); processQueue();
                addToHistory(task);
                notifyUser('CzDM - Download Complete', task.filename);
            }
        });
    } else {
        task.status = 'error';
        task.errorMessage = msg.error || 'Assembly failed';
        addToHistory(task);
        saveState(true); broadcast(); processQueue();
        cleanupOpfsAndBlob(msg.taskId, msg.blobUrl || null, 'Cleanup failed assembly storage');
        notifyUser('CzDM - Assembly Failed', `${task.filename}: ${task.errorMessage}`);
    }

    // FIX(BUG-03): Process next assembly in queue
    processAssemblyQueue();
}

const initPromise = (async () => {
    try {
        await initDB();
    } catch (e) {
        console.error('CzDM: initDB failed:', e);
    }
    await restoreState();
    await cleanOrphanedOPFS();
})();