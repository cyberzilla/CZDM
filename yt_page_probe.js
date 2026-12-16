(async function () {
    'use strict';

    const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);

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

    function getCfg(key) {
        try {
            if (window.ytcfg && typeof window.ytcfg.get === 'function') {
                const val = window.ytcfg.get(key);
                if (val !== undefined) return val;
            }
            if (window.ytcfg && window.ytcfg.data_) {
                return window.ytcfg.data_[key];
            }
        } catch (e) {}
        return undefined;
    }

    function getPlayerJsUrl() {
        const cfgUrl = getCfg('PLAYER_JS_URL');
        if (cfgUrl && typeof cfgUrl === 'string') return cfgUrl;
        try {
            const scripts = Array.from(document.querySelectorAll('script[src]'));
            for (const s of scripts) {
                if (s.src && /\/s\/player\/[^"']+\/base\.js/.test(s.src)) {
                    const parsed = new URL(s.src, location.href);
                    return parsed.pathname + parsed.search;
                }
            }
        } catch (e) {}
        return null;
    }

    function sanitizeFormatList(list) {
        if (!Array.isArray(list)) return [];
        return list.map((f) => ({
            itag:             f.itag,
            url:              f.url || null,
            signatureCipher:  f.signatureCipher || null,
            cipher:           f.cipher || null,
            mimeType:         f.mimeType || '',
            qualityLabel:     f.qualityLabel || '',
            width:            f.width || 0,
            height:           f.height || 0,
            fps:              f.fps || 0,
            bitrate:          f.bitrate || 0,
            contentLength:    f.contentLength || null,
            lastModified:     f.lastModified || '',
            approxDurationMs: f.approxDurationMs || '',
            xtags:            f.xtags || '',
            audioQuality:     f.audioQuality || '',
            audioChannels:    Number(f.audioChannels) || 0,
            audioTrack:       f.audioTrack ? { audioIsDefault: f.audioTrack.audioIsDefault !== false } : null,
            colorInfo:        f.colorInfo || null
        }));
    }

    let overrideVideoId = null;
    try {
        if (typeof window.__czdmTargetVideoId === 'string' && /^[a-zA-Z0-9_-]{6,20}$/.test(window.__czdmTargetVideoId)) {
            overrideVideoId = window.__czdmTargetVideoId;
        }
        delete window.__czdmTargetVideoId;
    } catch (e) {}

    const urlVideoId = getVideoId();
    const videoId = overrideVideoId || urlVideoId;
    if (!videoId) return { isYouTube: false };

    let playerResponse = null;
    let fromActivePlayer = false;

    try {
        const moviePlayer = document.getElementById('movie_player');
        if (moviePlayer && typeof moviePlayer.getPlayerResponse === 'function') {
            const resp = moviePlayer.getPlayerResponse();
            if (resp && resp.videoDetails && resp.videoDetails.videoId === videoId) {
                playerResponse = resp;
                if (!overrideVideoId || overrideVideoId === urlVideoId) {
                    fromActivePlayer = true;
                }
            }
        }
    } catch (e) {}

    if (!playerResponse) {
        try {
            const initial = window.ytInitialPlayerResponse;
            if (initial && initial.videoDetails && initial.videoDetails.videoId === videoId) {
                playerResponse = initial;
            }
        } catch (e) {}
    }

    if (!playerResponse) {
        const apiKey = getCfg('INNERTUBE_API_KEY');
        const context = getCfg('INNERTUBE_CONTEXT');
        const sts = getCfg('STS');
        if (apiKey && context && typeof fetch === 'function') {
            try {
                const payload = { context, videoId };
                if (sts) {
                    payload.playbackContext = { contentPlaybackContext: { signatureTimestamp: sts } };
                }
                const resp = await fetch(`/youtubei/v1/player?prettyPrint=false&key=${encodeURIComponent(apiKey)}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                if (resp.ok) {
                    const json = await resp.json();
                    if (json && json.videoDetails && json.videoDetails.videoId === videoId) {
                        playerResponse = json;
                    }
                }
            } catch (e) {}
        }
    }

    const MOBILE_INNERTUBE_CLIENTS = [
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

    function hasUsableAdaptivePair(sd) {
        const ad = Array.isArray(sd && sd.adaptiveFormats) ? sd.adaptiveFormats : [];
        let hasVideo = false;
        let hasAudio = false;
        for (const f of ad) {
            if (!f || (!f.url && !f.signatureCipher && !f.cipher)) continue;
            const m = String(f.mimeType || '').toLowerCase();
            if (m.startsWith('video/')) hasVideo = true;
            else if (m.startsWith('audio/')) hasAudio = true;
            if (hasVideo && hasAudio) return true;
        }
        return false;
    }

    async function fetchMobilePlayerResponse(id, apiKey) {
        if (!id || !apiKey || typeof fetch !== 'function') return null;
        const endpoint = `/youtubei/v1/player?prettyPrint=false&key=${encodeURIComponent(apiKey)}`;
        for (const client of MOBILE_INNERTUBE_CLIENTS) {
            const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const timer = (controller && typeof setTimeout === 'function')
                ? setTimeout(() => controller.abort(), 8000)
                : null;
            try {
                const opts = {
                    method:      'POST',
                    credentials: 'omit',
                    headers:     { 'Content-Type': 'application/json' },
                    body:        JSON.stringify({
                        videoId:        id,
                        contentCheckOk: true,
                        racyCheckOk:    true,
                        context:        { client }
                    })
                };
                if (controller) opts.signal = controller.signal;
                const resp = await fetch(endpoint, opts);
                if (!resp || !resp.ok) continue;
                const json = await resp.json();
                const status = json && json.playabilityStatus && json.playabilityStatus.status;
                if (status && status !== 'OK') continue;
                const vidMatch = !json.videoDetails || !json.videoDetails.videoId || json.videoDetails.videoId === id;
                if (vidMatch && hasUsableAdaptivePair(json.streamingData)) {
                    return json;
                }
            } catch (e) {
                // Try next mobile Innertube client
            } finally {
                if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
            }
        }
        return null;
    }

    function extractSabrMeta(resp) {
        const sd = resp && resp.streamingData;
        const sabrUrl = sd && sd.serverAbrStreamingUrl;
        const ustreamerConfig = resp && resp.playerConfig && resp.playerConfig.mediaCommonConfig
            && resp.playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig
            && resp.playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig.videoPlaybackUstreamerConfig;
        const adaptive = Array.isArray(sd && sd.adaptiveFormats) ? sd.adaptiveFormats : [];
        if (!sabrUrl || !ustreamerConfig || adaptive.length === 0) return null;
        const cfgCtx = getCfg('INNERTUBE_CONTEXT');
        const clientVersion = getCfg('INNERTUBE_CLIENT_VERSION')
            || (cfgCtx && cfgCtx.client && cfgCtx.client.clientVersion)
            || null;
        return {
            serverAbrStreamingUrl: sabrUrl,
            ustreamerConfig,
            clientVersion
        };
    }

    const innertubeApiKey = getCfg('INNERTUBE_API_KEY') || null;
    const playerJsUrl = getPlayerJsUrl();
    const webSabrMeta = extractSabrMeta(playerResponse);

    if (!hasUsableAdaptivePair(playerResponse && playerResponse.streamingData) && (!webSabrMeta || !fromActivePlayer) && innertubeApiKey) {
        const mobileResp = await fetchMobilePlayerResponse(videoId, innertubeApiKey);
        if (mobileResp) {
            const baseSd = (playerResponse && playerResponse.streamingData) || {};
            const mobSd = mobileResp.streamingData || {};
            const mobFormats = Array.isArray(mobSd.formats)
                ? mobSd.formats.filter(f => f && (f.url || f.signatureCipher || f.cipher))
                : [];
            const cleanWebFormats = (Array.isArray(baseSd.formats) ? baseSd.formats : []).filter((f) => {
                if (!f || !f.url) return !!(f && (f.signatureCipher || f.cipher));
                try {
                    return !new URL(f.url).searchParams.get('n');
                } catch (e) {
                    return true;
                }
            });
            const baseDetails = (playerResponse && playerResponse.videoDetails) || {};
            const mobDetails = mobileResp.videoDetails || {};
            playerResponse = {
                videoDetails: {
                    title:         baseDetails.title || mobDetails.title || 'YouTube Video',
                    lengthSeconds: baseDetails.lengthSeconds || mobDetails.lengthSeconds || 0
                },
                streamingData: {
                    formats:         mobFormats.length > 0 ? mobFormats : cleanWebFormats,
                    adaptiveFormats: mobSd.adaptiveFormats || []
                }
            };
        }
    }

    if (!playerResponse || !playerResponse.streamingData) {
        if (innertubeApiKey) {
            const docTitle = (!overrideVideoId || overrideVideoId === urlVideoId) && typeof document !== 'undefined' && document.title
                ? document.title.replace(/\s*-\s*YouTube$/, '')
                : '';
            const rawTitle = (playerResponse && playerResponse.videoDetails && playerResponse.videoDetails.title)
                || docTitle
                || 'YouTube Video';
            return {
                isYouTube:        true,
                videoId,
                title:            rawTitle,
                durationSeconds:  Number(playerResponse && playerResponse.videoDetails && playerResponse.videoDetails.lengthSeconds) || 0,
                playerJsUrl,
                innertubeApiKey,
                fromActivePlayer,
                formats:          [],
                adaptiveFormats:  []
            };
        }
        return {
            isYouTube: true,
            videoId,
            error: 'Could not extract streamingData from YouTube page'
        };
    }

    const details = playerResponse.videoDetails || {};
    const sd = playerResponse.streamingData || {};
    const sabrMeta = extractSabrMeta(playerResponse);

    return {
        isYouTube:        true,
        videoId,
        title:            details.title || 'YouTube Video',
        durationSeconds:  Number(details.lengthSeconds) || 0,
        playerJsUrl,
        innertubeApiKey,
        fromActivePlayer,
        sabr:             sabrMeta,
        formats:          sanitizeFormatList(sd.formats),
        adaptiveFormats:  sanitizeFormatList(sd.adaptiveFormats)
    };
})();
