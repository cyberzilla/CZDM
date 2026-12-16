(function () {
    'use strict';

    const BTN_HOST_ID   = '__czdm_yt_btn_host__';
    const MENU_HOST_ID  = '__czdm_yt_menu_host__';
    const MENU_ITEM_ATTR = 'data-czdm-menu-item';
    const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
    const CARD_CONTAINER_SELECTOR = [
        'yt-lockup-view-model',
        'ytd-rich-item-renderer',
        'ytd-rich-grid-media',
        'ytd-video-renderer',
        'ytd-compact-video-renderer',
        'ytd-grid-video-renderer',
        'ytd-playlist-video-renderer',
        'ytd-playlist-panel-video-renderer',
        'ytd-reel-item-renderer',
        'ytm-shorts-lockup-view-model',
        'ytm-shorts-lockup-view-model-v2',
        'ytm-video-with-context-renderer',
        'ytm-compact-video-renderer',
        'ytm-playlist-video-renderer',
        'ytm-rich-item-renderer',
        'ytmusic-responsive-list-item-renderer',
        'ytmusic-two-row-item-renderer'
    ].join(', ');
    const IGNORE_TRIGGER_ANCESTOR = '#masthead, ytd-masthead, ytd-topbar-menu-button-renderer, #movie_player';
    const POPUP_ROOT_SELECTOR = 'tp-yt-iron-dropdown, ytd-menu-popup-renderer, yt-sheet-view-model, ytm-bottom-sheet-renderer, bottom-sheet-container, ytm-menu-popup-renderer';

    let currentVideoId      = null;
    let activeTargetVideoId = null;
    let activeTargetTitle   = '';
    let activeIsCardTarget  = false;
    let cachedResult        = null;
    let isProbing           = false;
    let isMenuOpen          = false;
    let activeFilter        = 'all'; // 'all' | 'video' | 'audio'
    let queuedIds           = new Set();
    let mountScheduled      = false;
    let nativeMenuScheduled = false;
    let currentLayout       = 'watch'; // 'watch' | 'shorts' | 'music'
    let lastObservedHref    = location.href;

    let menuAnchorEl        = null;
    let menuAnchorRect      = null;
    let menuAnchorMode      = 'watch'; // 'watch' | 'shorts' | 'music' | 'card-menu'

    let pendingCardMenu     = null;
    let lastNonVideoClickAt = 0;
    const popupBindings     = new WeakMap();
    const observedPopups    = new WeakSet();

    let btnHost = null;
    let btnShadow = null;
    let btnEl = null;

    let menuHost = null;
    let menuShadow = null;
    let menuPanel = null;

    function extractVideoIdFromUrl(rawUrl) {
        if (!rawUrl || typeof rawUrl !== 'string') return null;
        try {
            const u = new URL(rawUrl, location.origin);
            const host = u.hostname.toLowerCase();
            if (!YT_HOSTS.has(host) && host !== 'youtu.be') return null;
            if (host === 'youtu.be') {
                const seg = u.pathname.split('/').filter(Boolean)[0] || '';
                return /^[a-zA-Z0-9_-]{6,20}$/.test(seg) ? seg : null;
            }
            if (u.pathname === '/watch') {
                const v = u.searchParams.get('v') || '';
                return /^[a-zA-Z0-9_-]{6,20}$/.test(v) ? v : null;
            }
            const segMatch = u.pathname.match(/^\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{6,20})(?:\/|$)/);
            return segMatch ? segMatch[1] : null;
        } catch (e) {
            return null;
        }
    }

    function getVideoId() {
        return extractVideoIdFromUrl(location.href);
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

    function createIconSvg(specs, size = 15, strokeWidth = 2) {
        const svg = svgEl('svg', {
            width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', 'stroke-width': String(strokeWidth), 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true'
        });
        for (const [tag, attrs] of specs) svg.appendChild(svgEl(tag, attrs));
        return svg;
    }

    function createDownloadIconSvg(size = 20) {
        return createIconSvg([
            ['path', { d: 'M12 4v11' }],
            ['polyline', { points: '7 10 12 15 17 10' }],
            ['path', { d: 'M5 19h14' }]
        ], size, 1.8);
    }

    function findSampleTonalButton(containerEl) {
        const roots = [containerEl, containerEl && containerEl.closest('ytd-menu-renderer, #actions')].filter(Boolean);
        for (const root of roots) {
            const buttons = root.querySelectorAll('button.yt-spec-button-shape-next--tonal, yt-button-view-model button, ytd-button-renderer button');
            for (const b of buttons) {
                if (btnHost && btnHost.contains(b)) continue;
                if (b.closest('segmented-like-dislike-button-view-model')) continue;
                if (!isVisibleElement(b)) continue;
                return b;
            }
        }
        for (const root of roots) {
            const segBtn = root.querySelector('segmented-like-dislike-button-view-model button.yt-spec-button-shape-next--tonal');
            if (segBtn && isVisibleElement(segBtn)) return segBtn;
        }
        return null;
    }

    function syncToolbarButtonStyles(containerEl) {
        if (!btnHost || !btnHost.isConnected) return;
        const target = containerEl || btnHost.parentElement;
        if (!target) return;

        if (currentLayout !== 'shorts') {
            const gapVal = parseFloat(getComputedStyle(target).columnGap || '0');
            btnHost.style.marginLeft = (Number.isFinite(gapVal) && gapVal > 0) ? '0px' : '8px';
        }

        const sample = findSampleTonalButton(target);
        if (!sample) return;
        const cs = getComputedStyle(sample);
        if (!sample.matches(':hover') && cs.backgroundColor && cs.backgroundColor !== 'transparent' && cs.backgroundColor !== 'rgba(0, 0, 0, 0)') {
            btnHost.style.setProperty('--cz-sampled-bg', cs.backgroundColor);
        }
        if (cs.color) {
            btnHost.style.setProperty('--cz-sampled-text', cs.color);
        }
        const h = parseFloat(cs.height);
        if (currentLayout !== 'shorts' && Number.isFinite(h) && h >= 30 && h <= 44) {
            btnHost.style.setProperty('--cz-sampled-h', `${Math.round(h)}px`);
            btnHost.style.setProperty('--cz-sampled-radius', `${Math.round(h / 2)}px`);
        }
        if (cs.fontFamily) btnHost.style.setProperty('--cz-sampled-font', cs.fontFamily);
        if (currentLayout !== 'shorts' && cs.fontSize) btnHost.style.setProperty('--cz-sampled-size', cs.fontSize);
        if (currentLayout !== 'shorts' && cs.fontWeight) btnHost.style.setProperty('--cz-sampled-weight', cs.fontWeight);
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
                --cz-bg-active: rgba(255, 255, 255, 0.27);
                --cz-text: #f1f1f1;
                --cz-focus: #3ea6ff;
            }
            :host(.light) {
                --cz-bg: rgba(0, 0, 0, 0.05);
                --cz-bg-hover: rgba(0, 0, 0, 0.1);
                --cz-bg-active: rgba(0, 0, 0, 0.16);
                --cz-text: #0f0f0f;
                --cz-focus: #065fd4;
            }
            .btn {
                all: unset;
                box-sizing: border-box;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                gap: 6px;
                height: var(--cz-sampled-h, 36px);
                padding: 0 12px;
                border: none;
                border-radius: var(--cz-sampled-radius, 18px);
                background: var(--cz-sampled-bg, var(--yt-spec-badge-chip-background, var(--cz-bg)));
                color: var(--cz-sampled-text, var(--yt-spec-text-primary, var(--cz-text)));
                font-family: var(--cz-sampled-font, "Roboto", "Arial", sans-serif);
                font-size: var(--cz-sampled-size, 14px);
                font-weight: var(--cz-sampled-weight, 500);
                line-height: 1;
                cursor: pointer;
                white-space: nowrap;
                user-select: none;
                transition: background-color 0.12s ease;
            }
            .btn.shorts {
                flex-direction: column;
                width: 48px;
                height: 48px;
                padding: 0;
                border-radius: 50%;
            }
            .btn:hover,
            .btn[aria-expanded="true"] {
                background: var(--yt-spec-button-chip-background-hover, var(--cz-bg-hover));
            }
            .btn:active {
                background: var(--cz-bg-active);
            }
            .btn:focus-visible {
                outline: 2px solid var(--cz-focus);
                outline-offset: 2px;
            }
            .caret {
                opacity: 0.9;
                transition: transform 0.15s ease;
            }
            .btn[aria-expanded="true"] .caret {
                transform: rotate(180deg);
            }
            .shorts-cap {
                margin-top: 4px;
                font-family: "Roboto", "Arial", sans-serif;
                font-size: 12px;
                font-weight: 500;
                color: var(--yt-spec-text-primary, var(--cz-text));
                text-align: center;
            }
            @media (prefers-reduced-motion: reduce) {
                .btn, .caret { transition: none; }
            }
        `;
        shadow.appendChild(styleEl);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = layout === 'shorts' ? 'btn shorts' : 'btn';
        btn.setAttribute('aria-label', 'Download with CzDM');
        btn.setAttribute('aria-haspopup', 'menu');
        btn.setAttribute('aria-expanded', 'false');

        btn.appendChild(createDownloadIconSvg(layout === 'shorts' ? 24 : 20));
        if (layout !== 'shorts') {
            const label = document.createElement('span');
            label.textContent = 'CzDM';
            const caret = createIconSvg([['polyline', { points: '6 9 12 15 18 9' }]], 14, 1.8);
            caret.classList.add('caret');
            btn.appendChild(label);
            btn.appendChild(caret);
        }

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (isMenuOpen && menuAnchorMode !== 'card-menu') {
                closeMenu(false);
            } else {
                const vid = getVideoId();
                if (!vid) return;
                openMenuForVideo({
                    videoId:    vid,
                    title:      getActiveWatchTitle(),
                    anchorEl:   btn,
                    anchorMode: layout
                });
            }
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
                --m-success: #047857;
                --m-warn-bg: #fef3c7;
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
            .retry-btn:focus-visible { outline: 2px solid var(--m-accent); outline-offset: 2px; }
            @media (prefers-reduced-motion: reduce) {
                .icon-btn, .tab, .row { transition: none; }
                .spinner { animation: none; border-top-color: var(--m-accent); }
            }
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
        document.querySelectorAll(`[${MENU_ITEM_ATTR}]`).forEach((el) => {
            el.classList.toggle('light', light);
        });
    }

    function getActiveWatchTitle() {
        const titleEl = document.querySelector(
            'ytd-watch-metadata h1 yt-formatted-string, ytd-watch-metadata h1, #above-the-fold #title h1, ytd-reel-video-renderer[is-active] h2'
        );
        const text = titleEl ? (titleEl.textContent || '').trim() : '';
        if (text) return text;
        if (typeof document !== 'undefined' && document.title) {
            return document.title.replace(/\s*-\s*YouTube$/, '').trim();
        }
        return '';
    }

    function positionMenu() {
        if (!isMenuOpen || !menuPanel) return;
        let rect = null;
        if (menuAnchorEl && isVisibleElement(menuAnchorEl)) {
            rect = menuAnchorEl.getBoundingClientRect();
        } else if (menuAnchorMode === 'card-menu' && menuAnchorRect) {
            rect = menuAnchorRect;
        }
        if (!rect || rect.width === 0 || rect.height === 0 || rect.bottom < 0 || rect.top > window.innerHeight) {
            closeMenu(false);
            return;
        }
        const menuW = Math.min(344, window.innerWidth - 24);
        let left = rect.left;
        if (menuAnchorMode === 'shorts') {
            left = rect.left - menuW - 10;
        } else if (menuAnchorMode === 'card-menu' && (rect.left + menuW > window.innerWidth - 12)) {
            left = rect.right - menuW;
        }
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
        const vid = activeTargetVideoId || getVideoId();
        if (!vid) return;
        if (!force && cachedResult && cachedResult.videoId === vid && cachedResult.ok) {
            renderMenu();
            return;
        }
        isProbing = true;
        renderMenu();
        const res = await sendMsg({
            action:       'yt_inline_probe',
            videoId:      vid,
            isCardTarget: activeIsCardTarget
        });
        if ((activeTargetVideoId || getVideoId()) !== vid) return;
        isProbing = false;
        cachedResult = res;
        renderMenu();
    }

    async function handleSelectItem(item, statusTagEl) {
        const vid = (cachedResult && cachedResult.videoId) || activeTargetVideoId || getVideoId();
        if (!vid || !item) return;

        statusTagEl.textContent = 'Adding…';
        let res = await sendMsg({ action: 'yt_inline_download', videoId: vid, itemId: item.id });
        if (res && res.expired) {
            const refreshed = await sendMsg({
                action:       'yt_inline_probe',
                videoId:      vid,
                isCardTarget: activeIsCardTarget
            });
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
        titleEl.textContent = (cachedResult && cachedResult.title) || activeTargetTitle || 'Download with CzDM';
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

    function openMenuForVideo({ videoId, title, anchorEl, fallbackRect, anchorMode }) {
        if (!videoId) return;
        if (videoId !== activeTargetVideoId) {
            cachedResult = null;
            isProbing = false;
            queuedIds.clear();
            activeFilter = 'all';
        }
        activeTargetVideoId = videoId;
        activeTargetTitle = title || '';
        activeIsCardTarget = anchorMode === 'card-menu';
        menuAnchorEl = anchorEl || null;
        menuAnchorRect = fallbackRect || null;
        menuAnchorMode = anchorMode || 'watch';

        const panel = ensureMenuHost();
        isMenuOpen = true;
        if (btnEl) {
            btnEl.setAttribute('aria-expanded', activeIsCardTarget ? 'false' : 'true');
        }
        panel.classList.add('open');
        fetchStreams(false);
    }

    function closeMenu(restoreFocus = false) {
        isMenuOpen = false;
        if (btnEl) {
            btnEl.setAttribute('aria-expanded', 'false');
        }
        if (restoreFocus) {
            if (menuAnchorEl && menuAnchorEl.isConnected && isVisibleElement(menuAnchorEl)) {
                menuAnchorEl.focus();
            } else if (btnEl && btnEl.isConnected) {
                btnEl.focus();
            }
        }
        if (menuPanel) menuPanel.classList.remove('open');
    }

    function removeInjectedButton(preserveCardMenu = false) {
        if (!preserveCardMenu || menuAnchorMode !== 'card-menu') {
            closeMenu(false);
        }
        if (btnHost && btnHost.parentNode) btnHost.parentNode.removeChild(btnHost);
        const stray = document.getElementById(BTN_HOST_ID);
        if (stray && stray.parentNode) stray.parentNode.removeChild(stray);
        btnHost = null;
        btnShadow = null;
        btnEl = null;
    }

    function ensureMounted() {
        const navChanged = location.href !== lastObservedHref;
        if (navChanged) {
            lastObservedHref = location.href;
            pendingCardMenu = null;
            closeMenu(false);
        }

        const vid = getVideoId();
        if (vid !== currentVideoId) {
            currentVideoId = vid;
            if (!activeIsCardTarget || navChanged) {
                cachedResult = null;
                isProbing = false;
                queuedIds.clear();
                activeFilter = 'all';
                closeMenu(false);
            }
        }

        if (!vid) {
            removeInjectedButton(true);
            return;
        }

        const target = findTargetContainer();
        if (!target) return;

        if (btnHost && btnHost.isConnected && btnHost.parentElement === target.el && currentLayout === target.layout && isVisibleElement(btnHost)) {
            syncThemeClasses();
            syncToolbarButtonStyles(target.el);
            return;
        }

        removeInjectedButton(true);
        const host = buildButtonDom(target.layout);
        target.el.appendChild(host);
        syncToolbarButtonStyles(target.el);
        requestAnimationFrame(() => syncToolbarButtonStyles(target.el));
        setTimeout(() => syncToolbarButtonStyles(target.el), 300);
    }

    function scheduleMount() {
        if (mountScheduled) return;
        mountScheduled = true;
        requestAnimationFrame(() => {
            mountScheduled = false;
            ensureMounted();
        });
    }

    function extractCardTitle(cardEl) {
        if (!cardEl) return '';
        const titleEl = cardEl.querySelector(
            '#video-title, #video-title-link, .yt-lockup-metadata-view-model__title, h3 a, h3, a[title]'
        );
        if (!titleEl) return '';
        const raw = (titleEl.textContent || titleEl.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
        return raw.length > 140 ? raw.slice(0, 140).trim() : raw;
    }

    function findCardRootFromTrigger(triggerEl) {
        const matched = triggerEl.closest(CARD_CONTAINER_SELECTOR);
        if (matched) return matched;

        let cur = triggerEl.parentElement;
        for (let depth = 0; depth < 10 && cur; depth++) {
            if (cur.matches('ytd-app, ytd-browse, ytd-search, ytd-watch-flexy, main, body, html')) break;
            const links = cur.querySelectorAll('a[href]');
            const vids = new Set();
            for (const a of links) {
                const v = extractVideoIdFromUrl(a.getAttribute('href') || a.href);
                if (v) vids.add(v);
                if (vids.size > 1) break;
            }
            if (vids.size === 1) return cur;
            cur = cur.parentElement;
        }
        return null;
    }

    function findCardContextFromTrigger(triggerEl) {
        if (!triggerEl || !triggerEl.isConnected) return null;
        if (triggerEl.closest(IGNORE_TRIGGER_ANCESTOR)) return null;

        const card = findCardRootFromTrigger(triggerEl);
        if (card) {
            const links = card.querySelectorAll(
                'a#video-title-link[href], a#video-title[href], a.yt-lockup-metadata-view-model__title[href], a#thumbnail[href], a[href]'
            );
            for (const a of links) {
                const vid = extractVideoIdFromUrl(a.getAttribute('href') || a.href);
                if (vid) {
                    return {
                        videoId: vid,
                        title:   extractCardTitle(card),
                        triggerEl
                    };
                }
            }
            return null;
        }

        if (triggerEl.closest('ytd-watch-metadata #actions, #above-the-fold #actions')) {
            const vid = getVideoId();
            if (vid) {
                return {
                    videoId: vid,
                    title:   getActiveWatchTitle(),
                    triggerEl
                };
            }
        }
        return null;
    }

    function getFirstInteractiveInPath(path) {
        for (const node of path) {
            if (!(node instanceof Element)) continue;
            if (node.matches('a[href]')) return { kind: 'link', el: node };
            if (node.matches('button, [role="button"], yt-icon-button, button-view-model')) {
                return { kind: 'button', el: node };
            }
        }
        return null;
    }

    function captureMenuTrigger(e) {
        if (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ') return;
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
        for (const node of path) {
            if (!(node instanceof Element)) continue;
            if (node === btnHost || node === menuHost || node.hasAttribute(MENU_ITEM_ATTR)) return;
            if (node.matches(POPUP_ROOT_SELECTOR)) return;
        }

        const hit = getFirstInteractiveInPath(path);
        if (!hit || hit.kind !== 'button') {
            if (e.type === 'pointerdown' || e.type === 'click') {
                pendingCardMenu = null;
                lastNonVideoClickAt = Date.now();
                scheduleNativeMenuSync();
            }
            return;
        }

        const ctx = findCardContextFromTrigger(hit.el);
        if (ctx) {
            pendingCardMenu = { ...ctx, timestamp: Date.now() };
            scheduleNativeMenuSync();
            setTimeout(scheduleNativeMenuSync, 50);
            setTimeout(scheduleNativeMenuSync, 160);
        } else {
            pendingCardMenu = null;
            lastNonVideoClickAt = Date.now();
            scheduleNativeMenuSync();
        }
    }

    function isPopupVisible(popupEl) {
        if (!popupEl || !popupEl.isConnected) return false;
        if (popupEl.getAttribute('aria-hidden') === 'true') return false;
        const cs = getComputedStyle(popupEl);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        return isVisibleElement(popupEl);
    }

    function findMenuListInPopup(popupEl) {
        if (!popupEl || popupEl.querySelector('ytd-multi-page-menu-renderer')) return null;
        const list = popupEl.querySelector(
            'ytd-menu-popup-renderer tp-yt-paper-listbox#items, ytd-menu-popup-renderer #items, yt-sheet-view-model yt-list-view-model, yt-sheet-view-model [role="menu"], yt-sheet-view-model [role="listbox"], ytm-menu-popup-renderer'
        );
        if (list) return list;
        if (popupEl.matches('ytm-menu-popup-renderer')) return popupEl;
        return popupEl.querySelector('yt-list-view-model');
    }

    function getNativeMenuItems(listEl) {
        const items = [];
        for (const child of listEl.children) {
            if (!(child instanceof Element)) continue;
            if (child.hasAttribute(MENU_ITEM_ATTR)) continue;
            const tag = child.tagName;
            if (tag === 'TEMPLATE' || tag === 'DOM-REPEAT' || tag === 'STYLE' || tag === 'HR' || tag === 'YTD-MENU-DIVIDER-RENDERER') continue;
            if (child.getAttribute('role') === 'separator') continue;
            const r = child.getBoundingClientRect();
            if (r.width <= 0 || r.height < 20) continue;
            items.push(child);
        }
        return items;
    }

    function clearInjectedMenuItem(containerEl) {
        if (!containerEl) return;
        containerEl.querySelectorAll(`[${MENU_ITEM_ATTR}]`).forEach((el) => el.remove());
    }

    function findMenuInsertionPoint(nativeItems) {
        for (const item of nativeItems) {
            const label = (item.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (item.tagName === 'YTD-MENU-SERVICE-ITEM-DOWNLOAD-RENDERER'
                || label === 'download'
                || label === 'unduh'
                || /^download\b/.test(label)) {
                return { refNode: item, where: 'after' };
            }
        }
        for (const item of nativeItems) {
            const label = (item.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (/^(share|bagikan|compartir|partager|teilen|bagikan video)$/.test(label)) {
                return { refNode: item, where: 'before' };
            }
        }
        const idx = Math.min(2, nativeItems.length - 1);
        return { refNode: nativeItems[idx], where: 'after' };
    }

    function syncInjectedMenuItemStyles(itemHost, sampleItem) {
        if (!itemHost || !sampleItem) return;
        const rowEl = sampleItem.matches('tp-yt-paper-item, button, a, [role="menuitem"], [role="option"]')
            ? sampleItem
            : (sampleItem.querySelector('tp-yt-paper-item, button, a, .yt-list-item-view-model__button-or-anchor, .yt-list-item-view-model__container, [role="menuitem"], [role="option"]') || sampleItem);

        const rowRect = rowEl.getBoundingClientRect();
        const iconEl = rowEl.querySelector('yt-icon, .yt-list-item-view-model__leading-icon, svg') || sampleItem.querySelector('yt-icon, svg');
        const textEl = rowEl.querySelector('yt-formatted-string, .yt-list-item-view-model__title, span') || rowEl;

        if (rowRect.height >= 30 && rowRect.height <= 60) {
            itemHost.style.setProperty('--czm-h', `${Math.round(rowRect.height)}px`);
        }
        if (iconEl) {
            const iconRect = iconEl.getBoundingClientRect();
            const textRect = textEl.getBoundingClientRect();
            if (iconRect.width >= 16 && iconRect.width <= 36) {
                itemHost.style.setProperty('--czm-icon-box', `${Math.round(iconRect.width)}px`);
            }
            const padLeft = Math.round(iconRect.left - rowRect.left);
            if (padLeft >= 8 && padLeft <= 32) {
                itemHost.style.setProperty('--czm-pad-left', `${padLeft}px`);
            }
            const gap = Math.round(textRect.left - iconRect.right);
            if (gap >= 8 && gap <= 32) {
                itemHost.style.setProperty('--czm-gap', `${gap}px`);
            }
        }

        const rcs = getComputedStyle(rowEl);
        if (rcs.paddingRight) itemHost.style.setProperty('--czm-pad-right', rcs.paddingRight);

        const tcs = getComputedStyle(textEl);
        if (tcs.fontFamily) itemHost.style.setProperty('--czm-font', tcs.fontFamily);
        if (tcs.fontSize) itemHost.style.setProperty('--czm-size', tcs.fontSize);
        if (tcs.fontWeight) itemHost.style.setProperty('--czm-weight', tcs.fontWeight);
        if (tcs.color) itemHost.style.setProperty('--czm-color', tcs.color);
    }

    function dismissNativePopup(popupEl) {
        try {
            const escOpts = {
                key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true
            };
            if (popupEl) popupEl.dispatchEvent(new KeyboardEvent('keydown', escOpts));
            document.dispatchEvent(new KeyboardEvent('keydown', escOpts));
            window.dispatchEvent(new KeyboardEvent('keydown', escOpts));
        } catch (e) {}

        if (popupEl && isPopupVisible(popupEl)) {
            const backdrop = document.querySelector('tp-yt-iron-backdrop[opened], tp-yt-iron-backdrop, .yt-backdrop');
            if (backdrop && isVisibleElement(backdrop)) {
                backdrop.click();
            }
        }
    }

    function createNativeMenuItem(popupEl) {
        const host = document.createElement('div');
        host.setAttribute(MENU_ITEM_ATTR, '1');
        host.style.cssText = 'all: initial; display: block; width: 100%;';
        host.classList.toggle('light', !isYouTubeDark());

        const shadow = host.attachShadow({ mode: 'closed' });
        const styleEl = document.createElement('style');
        styleEl.textContent = `
            :host {
                --czm-h: 36px;
                --czm-pad-left: 16px;
                --czm-pad-right: 16px;
                --czm-icon-box: 24px;
                --czm-gap: 16px;
                --czm-font: "Roboto", "Arial", sans-serif;
                --czm-size: 14px;
                --czm-weight: 400;
                --czm-color: #f1f1f1;
                --czm-hover: rgba(255, 255, 255, 0.1);
                --czm-active: rgba(255, 255, 255, 0.18);
                --czm-focus: #3ea6ff;
            }
            :host(.light) {
                --czm-color: #0f0f0f;
                --czm-hover: rgba(0, 0, 0, 0.05);
                --czm-active: rgba(0, 0, 0, 0.1);
                --czm-focus: #065fd4;
            }
            .menu-row {
                all: unset;
                box-sizing: border-box;
                display: flex;
                align-items: center;
                gap: var(--czm-gap);
                width: 100%;
                min-height: var(--czm-h);
                padding: 0 var(--czm-pad-right) 0 var(--czm-pad-left);
                color: var(--czm-color);
                font-family: var(--czm-font);
                font-size: var(--czm-size);
                font-weight: var(--czm-weight);
                line-height: 20px;
                cursor: pointer;
                text-align: left;
                user-select: none;
                white-space: nowrap;
                transition: background-color 0.1s ease;
            }
            .menu-row:hover {
                background: var(--czm-hover);
            }
            .menu-row:active {
                background: var(--czm-active);
            }
            .menu-row:focus-visible {
                outline: 2px solid var(--czm-focus);
                outline-offset: -2px;
            }
            .icon-slot {
                width: var(--czm-icon-box);
                height: var(--czm-icon-box);
                display: inline-flex;
                align-items: center;
                justify-content: center;
                flex-shrink: 0;
            }
            .label {
                flex: 1;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            @media (prefers-reduced-motion: reduce) {
                .menu-row { transition: none; }
            }
        `;
        shadow.appendChild(styleEl);

        const rowBtn = document.createElement('button');
        rowBtn.type = 'button';
        rowBtn.className = 'menu-row';
        rowBtn.setAttribute('role', 'menuitem');

        const iconSlot = document.createElement('span');
        iconSlot.className = 'icon-slot';
        iconSlot.appendChild(createBrandSvg(18));

        const label = document.createElement('span');
        label.className = 'label';
        label.textContent = 'Download with CzDM';

        rowBtn.appendChild(iconSlot);
        rowBtn.appendChild(label);
        shadow.appendChild(rowBtn);

        rowBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const payload = host._czdmBinding;
            if (!payload || !payload.videoId) return;
            const fallbackRect = host.getBoundingClientRect();
            const anchorEl = (payload.triggerEl && isVisibleElement(payload.triggerEl))
                ? payload.triggerEl
                : null;
            dismissNativePopup(host._czdmPopupEl || popupEl);
            openMenuForVideo({
                videoId:    payload.videoId,
                title:      payload.title,
                anchorEl,
                fallbackRect,
                anchorMode: 'card-menu'
            });
        });

        return host;
    }

    function observePopupAttributes(popupEl) {
        if (!popupEl || observedPopups.has(popupEl)) return;
        observedPopups.add(popupEl);
        const obs = new MutationObserver(() => scheduleNativeMenuSync());
        obs.observe(popupEl, {
            attributes:      true,
            attributeFilter: ['style', 'aria-hidden', 'opened', 'class']
        });
    }

    function syncNativeMenus() {
        const popups = document.querySelectorAll(
            'tp-yt-iron-dropdown, ytm-bottom-sheet-renderer, bottom-sheet-container, ytm-menu-popup-renderer'
        );
        const light = !isYouTubeDark();

        popups.forEach((popupEl) => {
            observePopupAttributes(popupEl);
            const listEl = findMenuListInPopup(popupEl);

            if (!isPopupVisible(popupEl)) {
                if (listEl) popupBindings.delete(listEl);
                clearInjectedMenuItem(popupEl);
                return;
            }
            if (!listEl) {
                clearInjectedMenuItem(popupEl);
                return;
            }

            if (pendingCardMenu && (Date.now() - pendingCardMenu.timestamp < 2500)) {
                popupBindings.set(listEl, { ...pendingCardMenu, boundAt: Date.now() });
                pendingCardMenu = null;
            }

            const binding = popupBindings.get(listEl);
            if (!binding || lastNonVideoClickAt > binding.boundAt) {
                popupBindings.delete(listEl);
                clearInjectedMenuItem(listEl);
                return;
            }

            const nativeItems = getNativeMenuItems(listEl);
            if (nativeItems.length === 0) return;

            const insertion = findMenuInsertionPoint(nativeItems);
            let itemHost = listEl.querySelector(`:scope > [${MENU_ITEM_ATTR}]`);
            if (!itemHost) {
                itemHost = createNativeMenuItem(popupEl);
            }
            itemHost.classList.toggle('light', light);
            itemHost._czdmBinding = binding;
            itemHost._czdmPopupEl = popupEl;

            const expectedRef = insertion.refNode;
            if (insertion.where === 'after') {
                if (expectedRef.nextElementSibling !== itemHost) {
                    expectedRef.insertAdjacentElement('afterend', itemHost);
                }
            } else if (expectedRef.previousElementSibling !== itemHost) {
                expectedRef.insertAdjacentElement('beforebegin', itemHost);
            }

            const sampleItem = nativeItems.find((it) => (it.textContent || '').trim().length > 0) || nativeItems[0];
            syncInjectedMenuItemStyles(itemHost, sampleItem);
        });
    }

    function scheduleNativeMenuSync() {
        if (nativeMenuScheduled) return;
        nativeMenuScheduled = true;
        requestAnimationFrame(() => {
            nativeMenuScheduled = false;
            syncNativeMenus();
        });
    }

    // Card menu trigger capture & outside-click / keyboard dismissal
    document.addEventListener('pointerdown', (e) => {
        captureMenuTrigger(e);
        if (!isMenuOpen) return;
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        if ((btnHost && path.includes(btnHost)) || (menuHost && path.includes(menuHost))) return;
        if (e.target === btnHost || e.target === menuHost) return;
        for (const node of path) {
            if (node instanceof Element && node.hasAttribute(MENU_ITEM_ATTR)) return;
        }
        closeMenu(false);
    }, true);

    document.addEventListener('click', captureMenuTrigger, true);

    document.addEventListener('keydown', (e) => {
        if (isMenuOpen && e.key === 'Escape') {
            e.preventDefault();
            closeMenu(true);
            return;
        }
        captureMenuTrigger(e);
    }, true);

    window.addEventListener('resize', () => { if (isMenuOpen) positionMenu(); }, { passive: true });
    window.addEventListener('scroll', () => { if (isMenuOpen) positionMenu(); }, { passive: true });

    // YouTube SPA & Theme observers
    window.addEventListener('yt-navigate-finish', () => {
        scheduleMount();
        scheduleNativeMenuSync();
    });
    window.addEventListener('yt-page-data-updated', scheduleMount);
    window.addEventListener('popstate', scheduleMount);

    const domObserver = new MutationObserver((mutations) => {
        const vid = getVideoId();
        if (vid && (!btnHost || !btnHost.isConnected)) {
            scheduleMount();
        } else if (!vid && btnHost && btnHost.isConnected) {
            scheduleMount();
        }
        for (const m of mutations) {
            const t = m.target;
            if (t instanceof Element && (t.closest('ytd-popup-container, tp-yt-iron-dropdown, ytm-bottom-sheet-renderer, bottom-sheet-container, ytm-menu-popup-renderer')
                || t.matches('ytd-app, body'))) {
                scheduleNativeMenuSync();
                break;
            }
        }
    });
    if (document.body || document.documentElement) {
        domObserver.observe(document.body || document.documentElement, { childList: true, subtree: true });
    }

    const themeObserver = new MutationObserver(() => {
        syncThemeClasses();
        syncToolbarButtonStyles();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['dark'] });

    // Initial mount + brief Polymer hydration fallback check
    ensureMounted();
    setTimeout(ensureMounted, 1000);
    setTimeout(ensureMounted, 2500);
})();
