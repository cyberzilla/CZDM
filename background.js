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

const DB_NAME      = 'CZDM_DB';
const DB_VERSION   = 1;
const CHUNK_SIZE   = 1024 * 1024 * 1; // 1 MB
const SAVE_INTERVAL = 2000;

const BROWSER_CONN_LIMIT = 6;

let db                = null;
let tasks             = new Map();
let activeControllers = new Map();
let lastSaveTime      = 0;
let broadcastInterval = null;
let broadcastPending  = false;
let assemblyQueue     = [];
let isAssembling      = false;

const bwThrottle = {
    bytes:  0,
    window: Date.now(),
    async check(amount) {
        const limit = (appSettings.bandwidthLimit || 0) * 1024;
        if (!limit) return;
        const now = Date.now();
        if (now - this.window >= 1000) { this.bytes = 0; this.window = now; }
        this.bytes += amount;
        if (this.bytes > limit) {
            const wait = Math.max(0, 1000 - (Date.now() - this.window));
            if (wait > 0) await new Promise(r => setTimeout(r, wait));
            this.bytes  = 0;
            this.window = Date.now();
        }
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
            t.speed        = 0;
            t.prevLoaded   = t.loaded;
            t.isConnecting = false;
            t.retryAfter   = 0;
            t.threads      = (t.threadStates && t.threadStates.length > 0) ? t.threadStates : [];
            t.retryCount   = t.retryCount || 0;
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

function saveState(force = false) {
    const now = Date.now();
    if (!force && (now - lastSaveTime < SAVE_INTERVAL)) return;
    lastSaveTime = now;
    const serialized = Array.from(tasks.entries()).map(([id, t]) => {
        const { speed, remainingTime, isConnecting, checkCompletion, handleError, ...cleanTask } = t;
        cleanTask.threadStates = t.threads ? t.threads.map(th => ({
            index: th.index, start: th.start, end: th.end,
            current: th.current, complete: th.complete
        })) : [];
        const copy = JSON.parse(JSON.stringify(cleanTask));
        delete copy.threads;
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
            tasks: Array.from(tasks.values())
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
                if (!tasks.has(cursor.value.taskId)) cursor.delete();
                cursor.continue();
            }
        };
    } catch (e) {
        console.error('CzDM: Garbage collector failed:', e.message);
    }
}

async function cleanOrphanedOPFS() {
    // FIX(P3-BUG-01): Skip cleanup if assembly is in progress to prevent deleting active OPFS files
    if (isAssembling || assemblyQueue.length > 0) return;
    try {
        if (!(await chrome.offscreen.hasDocument())) {
            await chrome.offscreen.createDocument({
                url: 'offscreen.html', reasons: ['BLOBS'], justification: 'Cleanup OPFS Storage'
            });
        }
        chrome.runtime.sendMessage({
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

function parseGoogleDriveLink(url) {
    if (!url) return url;
    const m = url.match(/drive\.google\.com\/.*\/d\/([a-zA-Z0-9_-]+)/);
    if (m && m[1]) return `https://drive.google.com/uc?export=download&id=${m[1]}`;
    return url;
}

function parseContentDisposition(disp) {
    if (!disp) return null;
    const rfc5987 = disp.match(/filename\*\s*=\s*([^;]+)/i);
    if (rfc5987) {
        const parts = rfc5987[1].trim().split("''");
        if (parts.length === 2) {
            try { return decodeURIComponent(parts[1]); } catch (e) {}
        }
    }
    const simple = disp.match(/filename\s*=\s*["']?([^"';\r\n]+)["']?/i);
    if (simple) {
        let name = simple[1].trim();
        try { name = decodeURIComponent(name); } catch (e) {}
        return name;
    }
    return null;
}

function parseContentRangeTotal(header) {
    if (!header) return 0;
    const total = header.split('/')[1];
    return (total && total !== '*') ? parseInt(total) : 0;
}

function sanitizeUrlForHistory(url) {
    try {
        const u = new URL(url);
        const sensitiveKeys = [
            'token', 'access_token', 'auth', 'key', 'apikey', 'api_key',
            'secret', 'password', 'passwd', 'session', 'sid',
            'x-amz-security-token', 'x-amz-credential', 'x-amz-signature',
            'x-goog-signature', 'sig', 'signature', 'jwt'
        ];
        for (const [key] of [...u.searchParams]) {
            if (sensitiveKeys.includes(key.toLowerCase())) {
                u.searchParams.set(key, '[REDACTED]');
            }
        }
        return u.toString();
    } catch (e) {
        return url;
    }
}

// FIX(P3-BUG-03): Sanitize filename to remove characters illegal on Windows/macOS
function sanitizeFilename(name) {
    if (!name) return 'download';
    return name.replace(/[<>:"\/\\|?*\x00-\x1f]/g, '_').replace(/_+/g, '_').trim() || 'download';
}

const HISTORY_MAX = 200;

function addToHistory(task) {
    chrome.storage.local.get('downloadHistory', (res) => {
        const history = res.downloadHistory || [];
        history.unshift({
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
        if (history.length > HISTORY_MAX) history.splice(HISTORY_MAX);
        chrome.storage.local.set({ downloadHistory: history });
    });
}

// FIX(P2-BUG-02): Keepalive alarm is now managed dynamically by updateBadge()
chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== 'czdm_keepalive') return;
    const hasActive = Array.from(tasks.values())
        .some(t => t.status === 'running' || t.status === 'assembling');
    if (hasActive) chrome.runtime.getPlatformInfo();
    // FIX(BUG-02): Also process retry-ready tasks on keepalive wakeup
    processQueue();
});

chrome.storage.onChanged.addListener((changes, ns) => {
    if (ns === 'local' && changes.settings) {
        appSettings = Object.assign({}, appSettings, changes.settings.newValue);
        processQueue();
    }
});

chrome.downloads.onCreated.addListener((item) => {
    if (!appSettings.autoOverride) return;
    if (item.byExtensionId === chrome.runtime.id) return;
    if (!item.url || (!item.url.startsWith('http://') && !item.url.startsWith('https://'))) return;

    // FIX: Cegah intercept "ghost downloads" atau restore otomatis dari Chrome
    if (item.state !== 'in_progress') return;
    const itemStartTime = new Date(item.startTime).getTime();
    if (Date.now() - itemStartTime > 15000) return; // Abaikan jika download dimulai dari lebih 15 detik yang lalu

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
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                if (tabs && tabs[0] && tabs[0].id) {
                    chrome.tabs.sendMessage(tabs[0].id, {
                        action: 'show_page_prompt',
                        url: item.url, fileSize: item.fileSize, filename: item.filename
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

chrome.downloads.onChanged.addListener((delta) => {
    if (!delta.state) return;
    const cur = delta.state.current;
    if (cur !== 'complete' && cur !== 'interrupted') return;
    for (const [, t] of tasks.entries()) {
        if (t.downloadId === delta.id && t.status === 'completed') {
            setTimeout(() => {
                chrome.runtime.sendMessage({ action: 'cleanup_opfs', taskId: t.id }).catch(() => {});
            }, 5000);
            break;
        }
    }
});

chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({
        id: 'czdm-download', title: 'Download with CZDM',
        contexts: ['link', 'image', 'video', 'audio']
    });
});

chrome.contextMenus.onClicked.addListener((info) => {
    if (info.menuItemId === 'czdm-download') {
        const url = info.linkUrl || info.srcUrl;
        if (url) queueDownload(url);
    }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg.action) {

        case 'add_task':
            queueDownload(msg.url);
            break;

        case 'add_batch_tasks':
            (msg.urls || []).forEach(url => queueDownload(url));
            break;

        case 'get_tasks':
            sendResponse(Array.from(tasks.values()));
            break;

        case 'open_file':
            if (msg.downloadId) chrome.downloads.open(msg.downloadId);
            break;

        case 'open_folder':
            if (msg.downloadId) chrome.downloads.show(msg.downloadId);
            break;

        case 'get_history':
            chrome.storage.local.get('downloadHistory', (res) => {
                sendResponse(res.downloadHistory || []);
            });
            return true;

        case 'clear_history':
            chrome.storage.local.set({ downloadHistory: [] });
            break;

        case 'check_url':
            handleCheckUrl(msg.url, sendResponse);
            return true;

        case 'pause_task': {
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
            break;
        }

        case 'resume_task': {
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
            break;
        }

        case 'cancel_task':
            cancelTask(msg.id);
            break;

        case 'clear_tasks':
            tasks.forEach((task, id) => {
                if (task.status === 'completed' || task.status === 'error') {
                    cleanupDB(id);
                    tasks.delete(id);
                }
            });
            saveState(true); broadcast(); updateBadge();
            break;

        case 'move_priority':
            movePriority(msg.id, msg.direction);
            break;

        case 'assembly_report':
            handleAssemblyReport(msg);
            break;

        case 'revoke_blob':
            chrome.runtime.sendMessage({ action: 'revoke_blob_url', url: msg.url }).catch(() => {});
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
        startDownload(task);
        if (getRunningCount() >= appSettings.maxConcurrent) break;
    }
    updateBadge();
}

async function queueDownload(rawUrl, providedFilename = '') {
    const url = parseGoogleDriveLink(rawUrl);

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
    if (providedFilename && typeof providedFilename === 'string' && providedFilename.trim()) {
        initialName = providedFilename.replace(/^.*[\\/]/, '');
    } else if (url.includes('drive.google.com')) {
        initialName = 'Google Drive File';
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
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs && tabs[0] && tabs[0].id) {
                chrome.tabs.sendMessage(tabs[0].id, {
                    action: 'show_page_notification', url, filename: initialName
                }).catch(() => {});
            }
        });
    }
}

async function handleCheckUrl(rawUrl, sendResponse) {
    const url        = parseGoogleDriveLink(rawUrl);
    const controller = new AbortController();
    const timeoutId  = setTimeout(() => controller.abort(), 15000);
    try {
        let resp = await fetch(url, { method: 'HEAD', signal: controller.signal });
        if (!resp.ok) resp = await fetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal: controller.signal });
        // SECURITY: Removed auto-credential retry to prevent cookie leakage to arbitrary servers
        clearTimeout(timeoutId);
        if (!resp.ok && resp.status !== 206 && resp.status !== 200) throw new Error(`HTTP ${resp.status}`);

        let size = 0;
        const cr = resp.headers.get('content-range');
        if (cr) size = parseContentRangeTotal(cr);
        else    size = parseInt(resp.headers.get('content-length') || '0');

        let name = parseContentDisposition(resp.headers.get('content-disposition'));
        if (!name) {
            name = url.split('/').pop().split('?')[0];
            try { name = decodeURIComponent(name); } catch (e) {}
        }

        const etag   = (resp.headers.get('etag') || '-').replace(/['"]/g, '');
        const sha256 = resp.headers.get('x-checksum-sha256')
            || resp.headers.get('x-amz-checksum-sha256') || '-';

        sendResponse({
            success: true, size, filename: name || 'unknown',
            mime: resp.headers.get('content-type') || 'unknown',
            checksum: etag, sha256
        });
        controller.abort();
    } catch (err) {
        clearTimeout(timeoutId);
        sendResponse({ success: false });
    }
}

async function startDownload(task) {
    if (!db) await initDB();
    task.status       = 'running';
    task.isConnecting = true;
    saveState(true);
    broadcast();

    const masterController = new AbortController();
    activeControllers.set(task.id, masterController);

    try {
        let response = await fetch(task.url, {
            method: 'GET', headers: { Range: 'bytes=0-0' }, signal: masterController.signal
        });

        // SECURITY: Tidak auto-retry dengan credentials untuk mencegah cookie leakage
        if (response.status === 401 || response.status === 403) {
            throw new Error(`Access Denied (HTTP ${response.status}). Server requires authentication.`);
        } else if (!response.ok && response.status !== 206) {
            throw new Error(`HTTP Error ${response.status}`);
        }

        task.isConnecting = false;

        task.finalUrl    = response.url;
        const cr         = response.headers.get('content-range');
        const cl         = response.headers.get('content-length');
        task.total       = cr ? parseContentRangeTotal(cr) : (cl ? parseInt(cl) : 0);
        task.isResumable = (response.status === 206)
            || (response.headers.get('accept-ranges') === 'bytes') || !!cr;
        task.serverHash  = (response.headers.get('etag') || '-').replace(/['"]/g, '');
        task.sha256      = response.headers.get('x-checksum-sha256')
            || response.headers.get('x-amz-checksum-sha256') || '-';
        task.mime        = response.headers.get('content-type') || 'unknown';

        const dispName = parseContentDisposition(response.headers.get('content-disposition'));
        if (dispName) {
            task.filename = dispName;
        } else if (!task.filename || task.filename === 'Pending...' || task.filename === 'Google Drive File') {
            let fn = task.finalUrl.split('/').pop().split('?')[0];
            try { fn = decodeURIComponent(fn); } catch (e) {}
            task.filename = fn || `file-${task.id}.bin`;
        }

        if (task.threads.length === 0) {
            let hostname        = '';
            try { hostname = new URL(task.finalUrl || task.url).hostname; } catch (e) {}
            const effectiveMax  = hostname ? getEffectiveMaxThreads(hostname) : appSettings.maxThreads;

            let optimalThreads = 1;
            if (task.isResumable && task.total > 0) {
                if      (task.total > 100 * 1024 * 1024) optimalThreads = 8;
                else if (task.total >  50 * 1024 * 1024) optimalThreads = 6;
                else if (task.total >  10 * 1024 * 1024) optimalThreads = 4;
            }
            optimalThreads = Math.min(optimalThreads, effectiveMax);

            const partSize = task.total > 0 ? Math.floor(task.total / optimalThreads) : 0;
            for (let i = 0; i < optimalThreads; i++) {
                const start = i * partSize;
                const end   = (i === optimalThreads - 1)
                    ? (task.total > 0 ? task.total - 1 : 0)
                    : (start + partSize - 1);
                task.threads.push({ index: i, start, end, current: start, complete: false });
            }
        } else if (!task.isResumable && task.threads.length <= 1) {
            task.threads = [{ index: 0, start: 0, end: task.total > 0 ? task.total - 1 : 0, current: 0, complete: false }];
        } else if (task.threads.length > 1) {
            task.isResumable = true;
        }

        saveState(true);
        broadcast();

        await new Promise((resolve, reject) => {
            task.checkCompletion = () => {
                if (masterController.signal.aborted) return;
                if (task.threads.every(t => t.complete)) resolve();
            };
            task.handleError = (e) => reject(e);

            const pending = task.threads.filter(t => !t.complete);
            if (pending.length === 0) {
                task.checkCompletion();
            } else {
                pending.forEach(t => {
                    downloadThread(task, t, masterController.signal).catch(e => {
                        if (e.name !== 'AbortError') task.handleError(e);
                    });
                });
            }
        });

        if (masterController.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (task.status === 'running') triggerAssembly(task);

    } catch (e) {
        task.isConnecting = false;
        const isAbort = e.name === 'AbortError';
        if (!isAbort) {
            masterController.abort();
            const maxRetries = appSettings.maxRetries || 3;
            if (task.retryCount < maxRetries) {
                task.retryCount++;
                const delay = Math.pow(2, task.retryCount) * 1000;
                task.status     = 'queued';
                // FIX(BUG-02): Use retryAfter timestamp instead of setTimeout.
                // Service worker may be terminated before setTimeout fires.
                // broadcastLoop (1s) and keepalive alarm (30s) will trigger processQueue()
                // which checks retryAfter before starting the task.
                task.retryAfter = Date.now() + delay;
                activeControllers.delete(task.id);
                saveState(true);
                broadcast();
                // FIX(BUG-05): Correct retry numbering
                notifyUser('CzDM - Retrying Download',
                    `${task.filename} — Retry ${task.retryCount} of ${maxRetries}`);
                return;
            }
            task.status = 'error';
            // FIX(P2-BUG-08): Extract filename from URL if task failed before headers
            if (task.filename === 'Pending...' || task.filename === 'Google Drive File') {
                try { task.filename = decodeURIComponent(task.url.split('/').pop().split('?')[0]) || task.filename; } catch (e) {}
            }
            addToHistory(task);
        }
        activeControllers.delete(task.id);
        saveState(true);
        broadcast();
        processQueue();
        if (!isAbort) notifyUser('CzDM - Download Failed', task.filename);
    }
}

async function downloadThread(task, threadInfo, signal) {
    const downloadUrl = task.finalUrl || task.url;
    let offset    = threadInfo.current;
    let streamPos = offset;

    if (!task.isResumable && offset > 0) {
        offset = streamPos = threadInfo.current = 0;
        if (task.threads.length === 1) task.loaded = 0;
        await cleanupDB(task.id);
    }

    const headers = {};
    if (task.isResumable || task.total > 0) {
        const endRange = (threadInfo.end > 0 && threadInfo.end >= offset) ? threadInfo.end : '';
        headers['Range'] = `bytes=${offset}-${endRange}`;
    }
    const options = { headers, signal };
    if (task.useCredentials) options.credentials = 'include';

    let bytesInBuffer = 0;

    try {
        const resp = await fetch(downloadUrl, options);
        if (!resp.ok && resp.status !== 206 && resp.status !== 200) throw new Error(`HTTP ${resp.status}`);

        if (offset > 0 && resp.status === 200) {
            if (task.threads.length > 1) {
                throw new Error('Server no longer supports multi-threading. Please restart download.');
            }
            // FIX(BUG-04): Recompute task.loaded from thread states to prevent underflow
            offset = streamPos = threadInfo.current = threadInfo.start;
            task.loaded = task.threads.reduce((sum, t) => sum + Math.max(0, t.current - t.start), 0);
            await cleanupDB(task.id);
        }

        const reader          = resp.body.getReader();
        let chunksArray       = [];
        let lastBroadcastTime = Date.now();

        while (true) {
            const { done, value } = await reader.read();
            if (done || signal.aborted) break;

            let chunk        = value;
            let isDynamicEnd = false;

            if (task.isResumable && threadInfo.end > 0
                && (threadInfo.current + chunk.length > threadInfo.end + 1)) {
                const allowed = (threadInfo.end + 1) - threadInfo.current;
                chunk = allowed > 0 ? chunk.slice(0, allowed) : new Uint8Array(0);
                isDynamicEnd = true;
            }

            const len = chunk.length;
            if (len > 0) {
                threadInfo.current += len;
                task.loaded        += len;
                chunksArray.push(chunk);
                bytesInBuffer      += len;
                await bwThrottle.check(len);
            }

            if (Date.now() - lastBroadcastTime > 500) {
                broadcast();
                lastBroadcastTime = Date.now();
            }

            if (bytesInBuffer >= CHUNK_SIZE) {
                await flushBufferToDB(task.id, chunksArray, bytesInBuffer, streamPos);
                streamPos    += bytesInBuffer;
                chunksArray   = [];
                bytesInBuffer = 0;
                throttledSave();
            }

            if (isDynamicEnd) { try { reader.cancel(); } catch (e) {} break; }
        }

        if (bytesInBuffer > 0) {
            await flushBufferToDB(task.id, chunksArray, bytesInBuffer, streamPos);
        }

        if (!signal.aborted) {
            threadInfo.complete = true;
            saveState(false);
            spawnNewThreadIfNeeded(task, signal);
            if (task.checkCompletion) task.checkCompletion();
        }

    } catch (e) {
        if (bytesInBuffer > 0) {
            threadInfo.current -= bytesInBuffer;
        }
        // FIX: Recompute task.loaded from thread state to prevent underflow/corruption
        task.loaded = task.threads.reduce((sum, t) => sum + Math.max(0, t.current - t.start), 0);
        throw e;
    }
}

function spawnNewThreadIfNeeded(task, signal) {
    if (!task.isResumable || task.total <= 0) return;

    let hostname = '';
    try { hostname = new URL(task.finalUrl || task.url).hostname; } catch (e) {}
    const effectiveMax  = hostname ? getEffectiveMaxThreads(hostname) : appSettings.maxThreads;
    const activeThreads = task.threads.filter(t => !t.complete).length;

    if (activeThreads >= effectiveMax || activeThreads === 0) return;

    let largestRemaining = 0, targetThread = null;
    task.threads.forEach(t => {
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
        const newThread  = { index: task.threads.length, start: mid, end: oldEnd, current: mid, complete: false };
        task.threads.push(newThread);
        task.threads.sort((a, b) => a.start - b.start);
        saveState(true);
        broadcast();
        downloadThread(task, newThread, signal).catch(e => {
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
        const tx = db.transaction(['chunks'], 'readwrite');
        tx.objectStore('chunks').put({ taskId, offset, data });
        tx.oncomplete = resolve;
        tx.onerror    = (e) => reject(e);
    });
}

function cleanupDB(taskId) {
    return new Promise((resolve) => {
        if (!db) return resolve();
        try {
            const tx    = db.transaction(['chunks'], 'readwrite');
            const store = tx.objectStore('chunks');
            const range = IDBKeyRange.bound([taskId, 0], [taskId, Infinity]);
            store.delete(range).onsuccess = resolve;
        } catch (e) { resolve(); }
    });
}

function cancelTask(id) {
    if (activeControllers.has(id)) {
        activeControllers.get(id).abort();
        activeControllers.delete(id);
    }
    if (tasks.has(id)) {
        tasks.delete(id);
        cleanupDB(id);
        // FIX: Ensure offscreen document exists before sending cleanup message
        (async () => {
            try {
                if (!(await chrome.offscreen.hasDocument())) {
                    await chrome.offscreen.createDocument({
                        url: 'offscreen.html', reasons: ['BLOBS'], justification: 'Cleanup OPFS Storage'
                    });
                }
                chrome.runtime.sendMessage({ action: 'cleanup_opfs', taskId: id }).catch(() => {});
            } catch (e) {}
        })();
        saveState(true);
        broadcast();
        processQueue();
    }
}

// FIX(BUG-03): Serialized assembly queue to prevent offscreen document race condition.
// Multiple concurrent triggerAssembly() calls would race on chrome.offscreen.hasDocument()
// and one createDocument() would fail since MV3 allows only one offscreen document.
function triggerAssembly(task) {
    task.status = 'assembling';
    saveState(true);
    broadcast();
    assemblyQueue.push(task.id);
    processAssemblyQueue();
}

async function processAssemblyQueue() {
    if (isAssembling || assemblyQueue.length === 0) return;
    isAssembling = true;
    const taskId = assemblyQueue[0];
    const task = tasks.get(taskId);
    if (!task) {
        assemblyQueue.shift();
        isAssembling = false;
        processAssemblyQueue();
        return;
    }
    try {
        if (!(await chrome.offscreen.hasDocument())) {
            await chrome.offscreen.createDocument({
                url: 'offscreen.html', reasons: ['BLOBS'], justification: 'Assembly large file'
            });
        }
        chrome.runtime.sendMessage({ action: 'assemble_file', taskId: task.id, filename: task.filename });
    } catch (e) {
        assemblyQueue.shift();
        isAssembling = false;
        task.status = 'error';
        addToHistory(task);
        saveState(true); broadcast(); processQueue();
        notifyUser('CzDM - Assembly Failed', task.filename);
        processAssemblyQueue();
    }
}

function handleAssemblyReport(msg) {
    // FIX(BUG-03): Dequeue completed assembly and unlock for next
    assemblyQueue = assemblyQueue.filter(id => id !== msg.taskId);
    isAssembling = false;

    const task = tasks.get(msg.taskId);
    if (!task) {
        processAssemblyQueue();
        return;
    }

    if (msg.success && msg.blobUrl) {
        task.localCrc32 = msg.crc32 || '-';
        chrome.downloads.download({
            url: msg.blobUrl, filename: sanitizeFilename(task.filename),
            saveAs: appSettings.downloadLocation === 'custom'
        }, (downloadId) => {
            const hasError  = !!chrome.runtime.lastError;
            task.status     = hasError ? 'error' : 'completed';
            if (downloadId) task.downloadId = downloadId;
            saveState(true); broadcast(); processQueue();
            addToHistory(task);
            if (!hasError) {
                cleanupDB(msg.taskId);
                notifyUser('CzDM - Download Complete', task.filename);
                setTimeout(() => {
                    chrome.runtime.sendMessage({ action: 'cleanup_opfs', taskId: msg.taskId }).catch(() => {});
                }, 8000);
            } else {
                notifyUser('CzDM - Save Failed', task.filename);
            }
            setTimeout(() => {
                chrome.runtime.sendMessage({ action: 'revoke_blob_url', url: msg.blobUrl }).catch(() => {});
            }, 10000);
        });
    } else {
        task.status = 'error';
        addToHistory(task);
        saveState(true); broadcast(); processQueue();
        notifyUser('CzDM - Assembly Failed', task.filename);
    }

    // FIX(BUG-03): Process next assembly in queue
    processAssemblyQueue();
}

initDB().then(() => {
    restoreState();
    cleanOrphanedOPFS();
});