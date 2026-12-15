chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !request) return;
    if (request.action === "show_page_notification") {
        chrome.storage.local.get('settings', (res) => {
            const theme = res.settings?.theme || 'auto';
            showCzdmNotification(request.url, request.filename, theme);
        });
        sendResponse({status: "ok"});
    } else if (request.action === "show_page_prompt") {
        chrome.storage.local.get('settings', (res) => {
            const theme = res.settings?.theme || 'auto';
            showCzdmPrompt(request.url, request.filename, request.fileSize, theme, sendResponse);
        });
        return true;
    }
});

// Mengekstrak nama dari Chrome langsung, atau mem-fallback dengan elegan untuk URL G-Drive
function extractCzdmFilename(url, providedName) {
    if (providedName && providedName !== 'Pending...' && providedName !== 'Google Drive File') {
        return providedName.replace(/^.*[\\\/]/, ''); // Menghapus format path 'C:\...' jika ada
    }
    if (providedName === 'Google Drive File') return 'Google Drive Document';
    if (!url) return 'Unknown File';
    try {
        if (url.includes('drive.google.com')) return 'Google Drive Document';
        let name = url.split('/').pop().split('?')[0];
        name = decodeURIComponent(name);
        return name || 'Unknown File';
    } catch(e) {
        return 'Unknown File';
    }
}

function formatBytes(bytes) {
    // FIX(BUG-13): Guard against Infinity input
    if (!+bytes || bytes <= 0 || !isFinite(bytes)) return 'Unknown Size';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

function getThemeStyles(themeMode) {
    const isDarkOS = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const isDark = themeMode === 'dark' || (themeMode === 'auto' && isDarkOS) || (themeMode === 'glass' && isDarkOS);

    if (themeMode === 'glass') {
        return {
            bg: isDark ? 'rgba(30, 41, 59, 0.65)' : 'rgba(255, 255, 255, 0.7)',
            text: isDark ? '#f8fafc' : '#0f172a',
            subText: isDark ? '#94a3b8' : '#64748b',
            border: isDark ? '1px solid rgba(255,255,255,0.1)' : '1px solid rgba(0,0,0,0.1)',
            backdrop: 'blur(16px)',
            overlayBg: 'rgba(15, 23, 42, 0.4)'
        };
    }

    if (isDark) {
        return {
            bg: '#1e293b',
            text: '#f8fafc',
            subText: '#94a3b8',
            border: '1px solid #334155',
            backdrop: 'none',
            overlayBg: 'rgba(15, 23, 42, 0.7)'
        };
    } else {
        return {
            bg: '#ffffff',
            text: '#0f172a',
            subText: '#64748b',
            border: '1px solid #e2e8f0',
            backdrop: 'none',
            overlayBg: 'rgba(15, 23, 42, 0.4)'
        };
    }
}

let shadowNotifHost  = null;
let shadowNotifStack = null;

// Singleton stack container — terisolasi di dalam closed Shadow DOM
function getCzdmNotifStack() {
    if (shadowNotifHost && shadowNotifHost.isConnected && shadowNotifStack) {
        return shadowNotifStack;
    }
    const HOST_ID = '__czdm_notif_host__';
    const existing = document.getElementById(HOST_ID);
    if (existing) existing.remove();

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all: initial; position: fixed; top: 20px; right: 20px; z-index: 2147483647; pointer-events: none;';

    const shadow = host.attachShadow({ mode: 'closed' });
    const stack = document.createElement('div');
    stack.style.cssText = `
        display: flex;
        flex-direction: column;
        gap: 10px;
        pointer-events: none;
        font-family: system-ui, -apple-system, sans-serif;
    `;
    shadow.appendChild(stack);
    (document.body || document.documentElement).appendChild(host);

    shadowNotifHost  = host;
    shadowNotifStack = stack;
    return stack;
}

function showCzdmNotification(url, providedFilename, themeMode) {
    const filename = extractCzdmFilename(url, providedFilename);
    const style    = getThemeStyles(themeMode);
    const stack    = getCzdmNotifStack();

    // Wrapper: digunakan untuk animasi collapse (naik) saat notifikasi di atas dihapus
    const wrapper = document.createElement('div');
    wrapper.style.cssText = `
        overflow: hidden;
        max-height: 200px;
        transition: max-height 0.35s ease, opacity 0.35s ease;
        opacity: 1;
    `;

    // Card notifikasi
    const card = document.createElement('div');
    card.style.cssText = `
        background: ${style.bg};
        color: ${style.text};
        padding: 14px 18px;
        border-radius: 8px;
        box-shadow: 0 10px 25px -5px rgba(0,0,0,0.3), 0 8px 10px -6px rgba(0,0,0,0.1);
        border: ${style.border};
        backdrop-filter: ${style.backdrop};
        -webkit-backdrop-filter: ${style.backdrop};
        display: flex;
        align-items: center;
        gap: 14px;
        border-left: 4px solid #3b82f6;
        width: 320px;
        transform: translateX(120%);
        opacity: 0;
        transition: transform 0.4s cubic-bezier(0.175, 0.885, 0.32, 1.275), opacity 0.35s ease;
    `;

    const iconDiv = document.createElement('div');
    iconDiv.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#3b82f6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
    iconDiv.style.cssText = `
        display: flex; align-items: center; justify-content: center;
        background: rgba(59, 130, 246, 0.15); padding: 7px; border-radius: 50%; flex-shrink: 0;
    `;

    const textContainer = document.createElement('div');
    textContainer.style.cssText = `display: flex; flex-direction: column; overflow: hidden; flex: 1;`;

    const titleObj = document.createElement('span');
    titleObj.textContent = 'Added to CzDM';
    titleObj.style.cssText = `font-size: 13px; font-weight: 600; margin-bottom: 3px; color: ${style.text}; line-height: 1.2;`;

    const fileObj = document.createElement('span');
    fileObj.textContent = filename;
    fileObj.style.cssText = `font-size: 11px; color: ${style.subText}; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.3;`;

    textContainer.appendChild(titleObj);
    textContainer.appendChild(fileObj);
    card.appendChild(iconDiv);
    card.appendChild(textContainer);
    wrapper.appendChild(card);
    stack.appendChild(wrapper);

    // Animasi masuk: slide dari kanan
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            card.style.transform = 'translateX(0)';
            card.style.opacity   = '1';
        });
    });

    // Dismiss: slide card keluar → collapse wrapper → hapus dari DOM
    // Item di bawahnya akan otomatis naik karena flex gap menyesuaikan
    setTimeout(() => {
        card.style.transform = 'translateX(120%)';
        card.style.opacity   = '0';
        setTimeout(() => {
            wrapper.style.maxHeight = '0px';
            wrapper.style.opacity   = '0';
            setTimeout(() => {
                if (wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
            }, 360);
        }, 350);
    }, 3500);
}

function showCzdmPrompt(url, providedFilename, fileSize, themeMode, sendResponse) {
    const filename = extractCzdmFilename(url, providedFilename);
    const displaySize = formatBytes(fileSize);
    const style = getThemeStyles(themeMode);

    const host = document.createElement('div');
    host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647;';
    const shadow = host.attachShadow({ mode: 'closed' });

    const overlay = document.createElement('div');
    overlay.style.cssText = `
        position: fixed; top: 0; left: 0; width: 100vw; height: 100vh;
        background: ${style.overlayBg}; backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px);
        z-index: 2147483647; display: flex; align-items: center; justify-content: center;
        font-family: system-ui, -apple-system, sans-serif;
        opacity: 0; transition: opacity 0.3s ease;
    `;

    const dialog = document.createElement('div');
    dialog.style.cssText = `
        background: ${style.bg}; color: ${style.text}; padding: 24px; border-radius: 12px;
        width: 90%; max-width: 400px; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5);
        border: ${style.border}; backdrop-filter: ${style.backdrop}; -webkit-backdrop-filter: ${style.backdrop};
        transform: translateY(20px); transition: transform 0.3s ease;
    `;

    const title = document.createElement('h3');
    title.style.cssText = 'margin: 0 0 16px 0; font-size: 18px; font-weight: 600; display: flex; align-items: center; gap: 8px;';
    title.innerHTML = `
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#3b82f6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="7 10 12 15 17 10"></polyline>
            <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>
        Download with CzDM?
    `;

    const infoBox = document.createElement('div');
    infoBox.style.cssText = `
        background: ${themeMode === 'light' ? 'rgba(0,0,0,0.03)' : 'rgba(0,0,0,0.2)'};
        padding: 12px; border-radius: 8px; margin-bottom: 24px;
        border: ${style.border};
    `;

    const fileRow = document.createElement('div');
    fileRow.style.cssText = 'display: flex; margin-bottom: 8px; font-size: 13px;';
    // SECURITY FIX: Use textContent instead of innerHTML to prevent XSS from malicious filenames
    const fileLabelSpan = document.createElement('span');
    fileLabelSpan.style.cssText = `color: ${style.subText}; width: 45px; flex-shrink: 0;`;
    fileLabelSpan.textContent = 'File:';
    const fileValueSpan = document.createElement('span');
    fileValueSpan.style.cssText = 'font-weight: 500; word-break: break-all;';
    fileValueSpan.textContent = filename;
    fileRow.appendChild(fileLabelSpan);
    fileRow.appendChild(document.createTextNode(' '));
    fileRow.appendChild(fileValueSpan);

    const sizeRow = document.createElement('div');
    sizeRow.style.cssText = 'display: flex; font-size: 13px;';
    const sizeLabelSpan = document.createElement('span');
    sizeLabelSpan.style.cssText = `color: ${style.subText}; width: 45px; flex-shrink: 0;`;
    sizeLabelSpan.textContent = 'Size:';
    const sizeValueSpan = document.createElement('span');
    sizeValueSpan.style.cssText = 'font-weight: 500; color: #3b82f6;';
    sizeValueSpan.textContent = displaySize;
    sizeRow.appendChild(sizeLabelSpan);
    sizeRow.appendChild(document.createTextNode(' '));
    sizeRow.appendChild(sizeValueSpan);

    infoBox.appendChild(fileRow);
    infoBox.appendChild(sizeRow);

    const btnContainer = document.createElement('div');
    btnContainer.style.cssText = 'display: flex; justify-content: flex-end; gap: 12px;';

    const btnCancel = document.createElement('button');
    btnCancel.textContent = 'Cancel';
    btnCancel.style.cssText = `
        padding: 8px 16px; border: 1px solid ${themeMode === 'light' ? '#cbd5e1' : '#475569'};
        border-radius: 6px; background: transparent; color: ${style.text}; font-weight: 500; cursor: pointer; transition: background 0.2s;
    `;
    btnCancel.onmouseover = () => btnCancel.style.background = themeMode === 'light' ? '#f1f5f9' : '#334155';
    btnCancel.onmouseout = () => btnCancel.style.background = 'transparent';
    btnCancel.onclick = () => { closePrompt(false); };

    const btnOk = document.createElement('button');
    btnOk.textContent = 'Download';
    btnOk.style.cssText = 'padding: 8px 16px; border: none; border-radius: 6px; background: #3b82f6; color: #ffffff; font-weight: 500; cursor: pointer; transition: background 0.2s;';
    btnOk.onmouseover = () => btnOk.style.background = '#2563eb';
    btnOk.onmouseout = () => btnOk.style.background = '#3b82f6';
    btnOk.onclick = () => { closePrompt(true); };

    let responded = false;
    function closePrompt(isDownload) {
        if (responded) return;
        responded = true;
        btnCancel.disabled = true;
        btnOk.disabled = true;
        overlay.style.opacity = '0';
        dialog.style.transform = 'translateY(20px)';
        setTimeout(() => {
            if (host.parentNode) host.parentNode.removeChild(host);
            try { sendResponse({ download: isDownload }); } catch (e) {}
        }, 300);
    }

    btnContainer.appendChild(btnCancel);
    btnContainer.appendChild(btnOk);
    dialog.appendChild(title);
    dialog.appendChild(infoBox);
    dialog.appendChild(btnContainer);
    overlay.appendChild(dialog);
    shadow.appendChild(overlay);
    (document.body || document.documentElement).appendChild(host);

    requestAnimationFrame(() => {
        overlay.style.opacity = '1';
        dialog.style.transform = 'translateY(0)';
    });
}