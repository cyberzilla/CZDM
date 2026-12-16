(function () {
    'use strict';

    const BTN_HOST_ID  = '__czdm_yt_btn_host__';
    const MENU_HOST_ID = '__czdm_yt_menu_host__';
    const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);

    let currentVideoId   = null;
    let cachedResult     = null;
    let isProbing        = false;
    let isMenuOpen       = false;
    let activeFilter     = 'all'; // 'all' | 'video' | 'audio'
    let queuedIds        = new Set();
    let mountScheduled   = false;
    let currentLayout    = 'watch'; // 'watch' | 'shorts' | 'music'

    let btnHost = null;
    let btnShadow = null;
    let btnEl = null;

    let menuHost = null;
    let menuShadow = null;
    let menuPanel = null;

    function getVideoId() {
        try {
            const u = new URL(location.href);
            if (!YT_HOSTS.has(u.hostname.toLowerCase())) return null;
            if (u.pathname === '/watch') {
                const v = u.searchParams.get('v') || '';
                return /^[a-zA-Z0-9_-]{6,20}$/.test(v) ? v : null;
            }
            const shorts = u.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{6,20})(?:\/|$)/);
            if (shorts) return shorts[1];
            const embed = u.pathname.match(/^\/embed\/([a-zA-Z0-9_-]{6,20})(?:\/|$)/);
            if (embed) return embed[1];
            return null;
        } catch (e) {
            return null;
        }
    }

    function isYouTubeDark() {
        if (document.documentElement.hasAttribute('dark')) return true;
        if (location.hostname === 'music.youtube.com') return true;
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
            && getComputedStyle(document.documentElement).colorScheme === 'dark';
    }

    function formatBytes(bytes) {
        if (!bytes || bytes <= 0 || !isFinite(bytes)) return '';
        const k = 1024;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
        return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
    }

    function formatDuration(sec) {
        if (!sec || !isFinite(sec) || sec <= 0) return '';
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = Math.floor(sec % 60);
        if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        return `${m}:${String(s).padStart(2, '0')}`;
    }

    function isVisibleElement(el) {
        if (!el || !el.isConnected) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
    }

    function findTargetContainer() {
        const path = location.pathname;
        if (location.hostname === 'music.youtube.com') {
            const musicBar = document.querySelector('ytmusic-player-bar .middle-controls-buttons');
            if (isVisibleElement(musicBar)) return { el: musicBar, layout: 'music' };
        }
        if (path.startsWith('/shorts/')) {
            const shortsSelectors = [
                'ytd-reel-video-renderer[is-active] #actions',
                'ytd-reel-video-renderer[is-active] ytd-reel-player-overlay-renderer #actions',
                'ytd-shorts #actions'
            ];
            for (const sel of shortsSelectors) {
                const el = document.querySelector(sel);
                if (isVisibleElement(el)) return { el, layout: 'shorts' };
            }
        }
        const watchSelectors = [
            'ytd-watch-metadata #top-level-buttons-computed',
            '#above-the-fold #top-level-buttons-computed',
            '#actions #top-level-buttons-computed'
        ];
        for (const sel of watchSelectors) {
            const candidates = Array.from(document.querySelectorAll(sel));
            const visible = candidates.find(isVisibleElement);
            if (visible) return { el: visible, layout: 'watch' };
        }
        return null;
    }

    function svgEl(tag, attrs) {
        const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
        return el;
    }

    // Pure createElementNS SVG mark (zero innerHTML -> passes YouTube Trusted Types CSP)
    function createBrandSvg(size) {
        const svg = svgEl('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true' });
        svg.style.flexShrink = '0';
        svg.appendChild(svgEl('rect', { x: '0.6', y: '0.6', width: '14.8', height: '14.8', rx: '4', fill: '#0B1325', stroke: '#38BDF8', 'stroke-width': '1' }));
        svg.appendChild(svgEl('path', { d: 'M2.6 2.8 Q4.6 2.6 6.2 4.6 L8 5.2 L9.8 4.6 Q11.4 2.6 13.4 2.8 Q12.6 4.6 12 5.6 L9.6 5.8 L8 5.2 L6.4 5.8 L4 5.6 Q3.4 4.6 2.6 2.8 Z', fill: '#E2E8F0' }));
        svg.appendChild(svgEl('path', { d: 'M3.2 5.9 L6.1 6.8 L5.6 7.9 L3 6.9 Z', fill: '#34D399' }));
        svg.appendChild(svgEl('path', { d: 'M12.8 5.9 L9.9 6.8 L10.4 7.9 L13 6.9 Z', fill: '#34D399' }));
        svg.appendChild(svgEl('path', { d: 'M6.8 8 H9.2 V10 H11.3 L8 12.7 L4.7 10 H6.8 Z', fill: '#38BDF8' }));
        svg.appendChild(svgEl('rect', { x: '4.2', y: '13.2', width: '7.6', height: '1.3', rx: '0.65', fill: '#7DD3FC' }));
        return svg;
    }

    function createIconSvg(specs, size = 15) {
        const svg = svgEl('svg', {
            width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true'
        });
        for (const [tag, attrs] of specs) svg.appendChild(svgEl(tag, attrs));
        return svg;
    }

    function buildButtonDom(layout) {
        currentLayout = layout;
        const host = document.createElement('div');
        host.id = BTN_HOST_ID;
        if (layout === 'shorts') {
            host.style.cssText = 'all: initial; display: flex; flex-direction: column; align-items: center; margin-top: 12px; flex: 0 0 auto;';
        } else {
            host.style.cssText = 'all: initial; display: inline-flex; align-items: center; margin-left: 8px; flex: 0 0 auto; vertical-align: middle;';
        }

        const shadow = host.attachShadow({ mode: 'closed' });
        const styleEl = document.createElement('style');
        styleEl.textContent = `
            :host {
                --cz-bg: rgba(255, 255, 255, 0.1);
                --cz-bg-hover: rgba(255, 255, 255, 0.2);
                --cz-text: #f1f5f9;
                --cz-border: rgba(56, 189, 248, 0.35);
            }
            :host(.light) {
                --cz-bg: rgba(0, 0, 0, 0.05);
                --cz-bg-hover: rgba(0, 0, 0, 0.1);
                --cz-text: #0f172a;
                --cz-border: rgba(59, 130, 246, 0.35);
            }
            .btn {
                all: unset;
                box-sizing: border-box;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 7px;
                height: 36px;
                padding: 0 13px 0 10px;
                border-radius: 18px;
                background: var(--cz-bg);
                border: 1px solid var(--cz-border);
                color: var(--cz-text);
                font-family: Roboto, "Segoe UI", Arial, sans-serif;
                font-size: 14px;
                font-weight: 500;
                line-height: 1;
                cursor: pointer;
                white-space: nowrap;
                transition: background 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
            }
            .btn.shorts {
                flex-direction: column;
                width: 48px;
                height: 48px;
                padding: 0;
                border-radius: 50%;
            }
            .btn:hover {
                background: var(--cz-bg-hover);
                border-color: #38BDF8;
            }
            .btn:active {
                transform: scale(0.97);
            }
            .btn:focus-visible {
                outline: 2px solid #38BDF8;
                outline-offset: 2px;
            }
            .btn[aria-expanded="true"] {
                border-color: #38BDF8;
                background: var(--cz-bg-hover);
            }
            .caret {
                opacity: 0.78;
                transition: transform 0.15s ease;
            }
            .btn[aria-expanded="true"] .caret {
                transform: rotate(180deg);
            }
            .shorts-cap {
                margin-top: 4px;
                font-family: Roboto, "Segoe UI", Arial, sans-serif;
                font-size: 12px;
                font-weight: 500;
                color: var(--cz-text);
                text-align: center;
            }
        `;
        shadow.appendChild(styleEl);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = layout === 'shorts' ? 'btn shorts' : 'btn';
        btn.setAttribute('aria-label', 'Download with CzDM');
        btn.setAttribute('aria-haspopup', 'menu');
        btn.setAttribute('aria-expanded', 'false');

        btn.appendChild(createBrandSvg(layout === 'shorts' ? 22 : 18));
        if (layout !== 'shorts') {
            const label = document.createElement('span');
            label.textContent = 'CzDM';
            const caret = createIconSvg([['polyline', { points: '6 9 12 15 18 9' }]], 14);
            caret.classList.add('caret');
            btn.appendChild(label);
            btn.appendChild(caret);
        }

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (isMenuOpen) closeMenu();
            else openMenu();
        });

        shadow.appendChild(btn);
        if (layout === 'shorts') {
            const cap = document.createElement('span');
            cap.className = 'shorts-cap';
            cap.textContent = 'CzDM';
            shadow.appendChild(cap);
        }

        btnHost = host;
        btnShadow = shadow;
        btnEl = btn;
        syncThemeClasses();
        return host;
    }

    function ensureMenuHost() {
        if (menuHost && menuHost.isConnected) return menuPanel;
        const stale = document.getElementById(MENU_HOST_ID);
        if (stale) stale.remove();

        const host = document.createElement('div');
        host.id = MENU_HOST_ID;
        host.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; z-index: 2147483647; pointer-events: none;';

        const shadow = host.attachShadow({ mode: 'closed' });
        const styleEl = document.createElement('style');
        styleEl.textContent = `
            :host {
                --m-bg: #0f172a;
                --m-surface: #1e293b;
                --m-border: #334155;
                --m-text: #f8fafc;
                --m-muted: #b8c4d4;
                --m-hover: rgba(56, 189, 248, 0.14);
                --m-pill: #1e293b;
                --m-pill-active: #2563eb;
                --m-accent: #38bdf8;
                --m-success: #10b981;
                --m-warn-bg: rgba(245, 158, 11, 0.14);
                --m-warn-text: #fbbf24;
            }
            :host(.light) {
                --m-bg: #ffffff;
                --m-surface: #f8fafc;
                --m-border: #e2e8f0;
                --m-text: #0f172a;
                --m-muted: #475569;
                --m-hover: #eff6ff;
                --m-pill: #f1f5f9;
                --m-pill-active: #2563eb;
                --m-accent: #2563eb;
                --m-success: #059669;
                --m-warn-bg: rgba(245, 158, 11, 0.12);
                --m-warn-text: #b45309;
            }
            .panel {
                display: none;
                pointer-events: auto;
                position: fixed;
                width: 344px;
                max-width: calc(100vw - 24px);
                background: var(--m-bg);
                color: var(--m-text);
                border: 1px solid var(--m-border);
                border-radius: 14px;
                box-shadow: 0 18px 40px -10px rgba(0, 0, 0, 0.55);
                font-family: "Segoe UI", Roboto, system-ui, sans-serif;
                overflow: hidden;
            }
            .panel.open { display: flex; flex-direction: column; }
            .hdr {
                display: flex;
                align-items: center;
                gap: 9px;
                padding: 11px 12px;
                background: var(--m-surface);
                border-bottom: 1px solid var(--m-border);
            }
            .hdr-info { flex: 1; min-width: 0; }
            .hdr-title {
                font-size: 13px;
                font-weight: 600;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .hdr-sub {
                margin-top: 2px;
                font-size: 11px;
                color: var(--m-muted);
            }
            .icon-btn {
                all: unset;
                box-sizing: border-box;
                width: 28px;
                height: 28px;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                border-radius: 8px;
                color: var(--m-muted);
                cursor: pointer;
                transition: background 0.12s, color 0.12s;
            }
            .icon-btn:hover { background: var(--m-hover); color: var(--m-text); }
            .icon-btn:focus-visible { outline: 2px solid var(--m-accent); }
            .tabs {
                display: flex;
                gap: 6px;
                padding: 8px 12px;
                border-bottom: 1px solid var(--m-border);
            }
            .tab {
                all: unset;
                box-sizing: border-box;
                padding: 5px 10px;
                border-radius: 999px;
                font-size: 12px;
                font-weight: 500;
                background: var(--m-pill);
                color: var(--m-muted);
                cursor: pointer;
                transition: background 0.12s, color 0.12s;
            }
            .tab.active {
                background: var(--m-pill-active);
                color: #ffffff;
            }
            .tab:focus-visible { outline: 2px solid var(--m-accent); outline-offset: 1px; }
            .warn {
                padding: 8px 12px;
                font-size: 11px;
                line-height: 1.35;
                background: var(--m-warn-bg);
                color: var(--m-warn-text);
                border-bottom: 1px solid var(--m-border);
            }
            .list {
                max-height: 310px;
                overflow-y: auto;
                padding: 6px;
                display: flex;
                flex-direction: column;
                gap: 4px;
            }
            .list::-webkit-scrollbar { width: 6px; }
            .list::-webkit-scrollbar-thumb { background: var(--m-border); border-radius: 3px; }
            .row {
                all: unset;
                box-sizing: border-box;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                width: 100%;
                padding: 9px 10px;
                border-radius: 9px;
                cursor: pointer;
                text-align: left;
                transition: background 0.12s;
            }
            .row:hover { background: var(--m-hover); }
            .row:focus-visible { outline: 2px solid var(--m-accent); }
            .row-left { min-width: 0; flex: 1; }
            .row-q {
                display: flex;
                align-items: center;
                gap: 6px;
                font-size: 13px;
                font-weight: 600;
                color: var(--m-text);
            }
            .hd-pill {
                font-size: 10px;
                font-weight: 700;
                padding: 1px 5px;
                border-radius: 4px;
                background: rgba(56, 189, 248, 0.16);
                color: var(--m-accent);
            }
            .row-sub {
                margin-top: 2px;
                font-size: 11px;
                color: var(--m-muted);
            }
            .row-right {
                display: flex;
                align-items: center;
                gap: 7px;
                flex-shrink: 0;
            }
            .size {
                font-size: 12px;
                font-weight: 500;
                color: var(--m-accent);
                font-variant-numeric: tabular-nums;
            }
            .tag {
                font-size: 10px;
                font-weight: 600;
                padding: 2px 6px;
                border-radius: 5px;
                background: var(--m-surface);
                border: 1px solid var(--m-border);
                color: var(--m-muted);
            }
            .tag.ok {
                border-color: var(--m-success);
                color: var(--m-success);
            }
            .state {
                padding: 24px 16px;
                text-align: center;
                font-size: 13px;
                color: var(--m-muted);
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: 10px;
            }
            .spinner {
                width: 20px;
                height: 20px;
                border: 2px solid var(--m-border);
                border-top-color: var(--m-accent);
                border-radius: 50%;
                animation: czspin 0.7s linear infinite;
            }
            @keyframes czspin { to { transform: rotate(360deg); } }
            .retry-btn {
                all: unset;
                padding: 6px 12px;
                border-radius: 8px;
                background: #2563eb;
                color: #fff;
                font-size: 12px;
                font-weight: 500;
                cursor: pointer;
            }
            .retry-btn:hover { background: #1d4ed8; }
        `;
        shadow.appendChild(styleEl);

        const panel = document.createElement('div');
        panel.className = 'panel';
        panel.setAttribute('role', 'menu');
        shadow.appendChild(panel);
        document.documentElement.appendChild(host);

        menuHost = host;
        menuShadow = shadow;
        menuPanel = panel;
        syncThemeClasses();
        return panel;
    }

    function syncThemeClasses() {
        const light = !isYouTubeDark();
        if (btnHost) btnHost.classList.toggle('light', light);
        if (menuHost) menuHost.classList.toggle('light', light);
    }

    function positionMenu() {
        if (!isMenuOpen || !btnEl || !menuPanel) return;
        const rect = btnEl.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0 || rect.bottom < 0 || rect.top > window.innerHeight) {
            closeMenu(false);
            return;
        }
        const menuW = Math.min(344, window.innerWidth - 24);
        let left = rect.left;
        if (currentLayout === 'shorts') left = rect.left - menuW - 10;
        if (left + menuW > window.innerWidth - 12) left = window.innerWidth - menuW - 12;
        if (left < 12) left = 12;

        const spaceBelow = window.innerHeight - rect.bottom - 20;
        const spaceAbove = rect.top - 20;
        const openUp = spaceBelow < 220 && spaceAbove > spaceBelow;
        const availPanelH = Math.max(160, Math.min(430, openUp ? spaceAbove : spaceBelow));

        const listEl = menuPanel.querySelector('.list');
        if (listEl) {
            let chromeH = 0;
            for (const child of menuPanel.children) {
                if (child !== listEl) chromeH += child.offsetHeight || 0;
            }
            const listMaxH = Math.max(96, availPanelH - chromeH - 2);
            listEl.style.maxHeight = `${Math.floor(listMaxH)}px`;
        }

        const finalPanelH = Math.min(availPanelH, menuPanel.offsetHeight || availPanelH);
        const top = openUp
            ? Math.max(12, rect.top - finalPanelH - 8)
            : Math.min(window.innerHeight - finalPanelH - 12, rect.bottom + 8);

        menuPanel.style.left = `${Math.round(left)}px`;
        menuPanel.style.top = `${Math.round(Math.max(12, top))}px`;
    }

    function sendMsg(payload) {
        return new Promise((resolve) => {
            try {
                chrome.runtime.sendMessage(payload, (res) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, error: chrome.runtime.lastError.message || 'Extension communication failed' });
                    } else {
                        resolve(res || { ok: false, error: 'Empty response' });
                    }
                });
            } catch (e) {
                resolve({ ok: false, error: e && e.message ? e.message : 'Extension context invalidated' });
            }
        });
    }

    async function fetchStreams(force = false) {
        const vid = getVideoId();
        if (!vid) return;
        if (!force && cachedResult && cachedResult.videoId === vid && cachedResult.ok) {
            renderMenu();
            return;
        }
        isProbing = true;
        renderMenu();
        const res = await sendMsg({ action: 'yt_inline_probe', videoId: vid });
        if (getVideoId() !== vid) return;
        isProbing = false;
        cachedResult = res;
        renderMenu();
    }

    async function handleSelectItem(item, statusTagEl) {
        const vid = (cachedResult && cachedResult.videoId) || getVideoId();
        if (!vid || !item) return;

        statusTagEl.textContent = 'Adding…';
        let res = await sendMsg({ action: 'yt_inline_download', videoId: vid, itemId: item.id });
        if (res && res.expired) {
            const refreshed = await sendMsg({ action: 'yt_inline_probe', videoId: vid });
            if (refreshed && refreshed.ok) {
                cachedResult = refreshed;
                res = await sendMsg({ action: 'yt_inline_download', videoId: refreshed.videoId, itemId: item.id });
            }
        }
        if (res && res.ok) {
            queuedIds.add(item.id);
            statusTagEl.classList.add('ok');
            statusTagEl.textContent = res.duplicate ? 'In Queue' : 'Queued ✓';
        } else {
            statusTagEl.textContent = 'Error';
            if (cachedResult) {
                cachedResult.warning = (res && res.error) ? res.error : 'Could not queue download';
                renderMenu();
            }
        }
    }

    function renderMenu() {
        const panel = ensureMenuHost();
        syncThemeClasses();
        panel.textContent = '';

        // Header
        const hdr = document.createElement('div');
        hdr.className = 'hdr';
        hdr.appendChild(createBrandSvg(20));

        const info = document.createElement('div');
        info.className = 'hdr-info';
        const titleEl = document.createElement('div');
        titleEl.className = 'hdr-title';
        titleEl.textContent = (cachedResult && cachedResult.title) || 'Download with CzDM';
        const subEl = document.createElement('div');
        subEl.className = 'hdr-sub';
        if (isProbing) {
            subEl.textContent = 'Resolving available streams…';
        } else if (cachedResult && cachedResult.ok) {
            const dur = formatDuration(cachedResult.durationSeconds);
            const cnt = (cachedResult.items || []).length;
            subEl.textContent = `${dur ? dur + ' • ' : ''}${cnt} format${cnt === 1 ? '' : 's'}`;
        } else {
            subEl.textContent = 'CzDM Media Grabber';
        }
        info.appendChild(titleEl);
        info.appendChild(subEl);
        hdr.appendChild(info);

        const refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'icon-btn';
        refreshBtn.setAttribute('aria-label', 'Rescan streams');
        refreshBtn.title = 'Rescan streams';
        refreshBtn.appendChild(createIconSvg([
            ['polyline', { points: '23 4 23 10 17 10' }],
            ['path', { d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' }]
        ], 15));
        refreshBtn.onclick = () => fetchStreams(true);
        hdr.appendChild(refreshBtn);

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'icon-btn';
        closeBtn.setAttribute('aria-label', 'Close');
        closeBtn.appendChild(createIconSvg([
            ['line', { x1: '18', y1: '6', x2: '6', y2: '18' }],
            ['line', { x1: '6', y1: '6', x2: '18', y2: '18' }]
        ], 15));
        closeBtn.onclick = () => closeMenu(true);
        hdr.appendChild(closeBtn);

        panel.appendChild(hdr);

        if (isProbing) {
            const box = document.createElement('div');
            box.className = 'state';
            const spin = document.createElement('div');
            spin.className = 'spinner';
            const msg = document.createElement('span');
            msg.textContent = 'Scanning YouTube streams…';
            box.appendChild(spin);
            box.appendChild(msg);
            panel.appendChild(box);
            positionMenu();
            return;
        }

        if (!cachedResult || !cachedResult.ok) {
            const box = document.createElement('div');
            box.className = 'state';
            const msg = document.createElement('span');
            msg.textContent = (cachedResult && cachedResult.error) || 'Could not resolve streams for this video.';
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'retry-btn';
            retry.textContent = 'Retry';
            retry.onclick = () => fetchStreams(true);
            box.appendChild(msg);
            box.appendChild(retry);
            panel.appendChild(box);
            positionMenu();
            return;
        }

        if (cachedResult.warning) {
            const warn = document.createElement('div');
            warn.className = 'warn';
            warn.textContent = cachedResult.warning;
            panel.appendChild(warn);
        }

        // Filter pills
        const tabs = document.createElement('div');
        tabs.className = 'tabs';
        const filterDefs = [
            { id: 'all',   label: 'All' },
            { id: 'video', label: 'Video' },
            { id: 'audio', label: 'Audio' }
        ];
        filterDefs.forEach((f) => {
            const t = document.createElement('button');
            t.type = 'button';
            t.className = activeFilter === f.id ? 'tab active' : 'tab';
            t.textContent = f.label;
            t.onclick = () => {
                activeFilter = f.id;
                renderMenu();
            };
            tabs.appendChild(t);
        });
        panel.appendChild(tabs);

        const allItems = cachedResult.items || [];
        const filtered = allItems.filter((it) => {
            if (activeFilter === 'audio') return it.kind === 'audio';
            if (activeFilter === 'video') return it.kind !== 'audio';
            return true;
        });

        if (filtered.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'state';
            empty.textContent = 'No formats match this filter.';
            panel.appendChild(empty);
            positionMenu();
            return;
        }

        const list = document.createElement('div');
        list.className = 'list';
        filtered.forEach((item) => {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'row';
            row.setAttribute('role', 'menuitem');

            const left = document.createElement('div');
            left.className = 'row-left';

            const qLine = document.createElement('div');
            qLine.className = 'row-q';
            const qText = document.createElement('span');
            qText.textContent = item.qualityLabel || 'Stream';
            qLine.appendChild(qText);
            if (item.kind !== 'audio' && item.height >= 720) {
                const hd = document.createElement('span');
                hd.className = 'hd-pill';
                hd.textContent = item.height >= 2160 ? '4K' : (item.height >= 1440 ? '2K' : 'HD');
                qLine.appendChild(hd);
            }

            const subLine = document.createElement('div');
            subLine.className = 'row-sub';
            const extLabel = (item.outputExt || 'mp4').toUpperCase();
            subLine.textContent = item.codecLabel ? `${item.codecLabel} • ${extLabel}` : extLabel;

            left.appendChild(qLine);
            left.appendChild(subLine);

            const right = document.createElement('div');
            right.className = 'row-right';

            const sz = formatBytes(item.size);
            if (sz) {
                const szSpan = document.createElement('span');
                szSpan.className = 'size';
                szSpan.textContent = sz;
                right.appendChild(szSpan);
            }

            const tag = document.createElement('span');
            tag.className = 'tag';
            if (queuedIds.has(item.id)) {
                tag.classList.add('ok');
                tag.textContent = 'Queued ✓';
            } else {
                tag.textContent = item.requiresMux ? 'Mux' : 'Direct';
            }
            right.appendChild(tag);

            row.appendChild(left);
            row.appendChild(right);
            row.onclick = () => handleSelectItem(item, tag);
            list.appendChild(row);
        });
        panel.appendChild(list);
        positionMenu();
    }

    function openMenu() {
        const panel = ensureMenuHost();
        isMenuOpen = true;
        if (btnEl) btnEl.setAttribute('aria-expanded', 'true');
        panel.classList.add('open');
        fetchStreams(false);
    }

    function closeMenu(restoreFocus = false) {
        isMenuOpen = false;
        if (btnEl) {
            btnEl.setAttribute('aria-expanded', 'false');
            if (restoreFocus) btnEl.focus();
        }
        if (menuPanel) menuPanel.classList.remove('open');
    }

    function removeInjectedButton() {
        closeMenu(false);
        if (btnHost && btnHost.parentNode) btnHost.parentNode.removeChild(btnHost);
        const stray = document.getElementById(BTN_HOST_ID);
        if (stray && stray.parentNode) stray.parentNode.removeChild(stray);
        btnHost = null;
        btnShadow = null;
        btnEl = null;
    }

    function ensureMounted() {
        const vid = getVideoId();
        if (vid !== currentVideoId) {
            currentVideoId = vid;
            cachedResult = null;
            isProbing = false;
            queuedIds.clear();
            activeFilter = 'all';
            closeMenu(false);
        }

        if (!vid) {
            removeInjectedButton();
            return;
        }

        const target = findTargetContainer();
        if (!target) return;

        if (btnHost && btnHost.isConnected && btnHost.parentElement === target.el && currentLayout === target.layout && isVisibleElement(btnHost)) {
            syncThemeClasses();
            return;
        }

        removeInjectedButton();
        const host = buildButtonDom(target.layout);
        target.el.appendChild(host);
    }

    function scheduleMount() {
        if (mountScheduled) return;
        mountScheduled = true;
        requestAnimationFrame(() => {
            mountScheduled = false;
            ensureMounted();
        });
    }

    // Outside-click & keyboard dismissal
    document.addEventListener('pointerdown', (e) => {
        if (!isMenuOpen) return;
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        if ((btnHost && path.includes(btnHost)) || (menuHost && path.includes(menuHost))) return;
        if (e.target === btnHost || e.target === menuHost) return;
        closeMenu(false);
    }, true);

    document.addEventListener('keydown', (e) => {
        if (isMenuOpen && e.key === 'Escape') {
            e.preventDefault();
            closeMenu(true);
        }
    }, true);

    window.addEventListener('resize', () => { if (isMenuOpen) positionMenu(); }, { passive: true });
    window.addEventListener('scroll', () => { if (isMenuOpen) positionMenu(); }, { passive: true });

    // YouTube SPA & Theme observers
    window.addEventListener('yt-navigate-finish', scheduleMount);
    window.addEventListener('yt-page-data-updated', scheduleMount);
    window.addEventListener('popstate', scheduleMount);

    const domObserver = new MutationObserver(() => {
        const vid = getVideoId();
        if (vid && (!btnHost || !btnHost.isConnected)) {
            scheduleMount();
        } else if (!vid && btnHost && btnHost.isConnected) {
            scheduleMount();
        }
    });
    if (document.body || document.documentElement) {
        domObserver.observe(document.body || document.documentElement, { childList: true, subtree: true });
    }

    const themeObserver = new MutationObserver(syncThemeClasses);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['dark'] });

    // Initial mount + brief Polymer hydration fallback check
    ensureMounted();
    setTimeout(ensureMounted, 1000);
    setTimeout(ensureMounted, 2500);
})();
