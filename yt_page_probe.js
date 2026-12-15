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
            itag:            f.itag,
            url:             f.url || null,
            signatureCipher: f.signatureCipher || null,
            cipher:          f.cipher || null,
            mimeType:        f.mimeType || '',
            qualityLabel:    f.qualityLabel || '',
            height:          f.height || 0,
            fps:             f.fps || 0,
            bitrate:         f.bitrate || 0,
            contentLength:   f.contentLength || null
        }));
    }

    const videoId = getVideoId();
    if (!videoId) return { isYouTube: false };

    let playerResponse = null;

    try {
        const moviePlayer = document.getElementById('movie_player');
        if (moviePlayer && typeof moviePlayer.getPlayerResponse === 'function') {
            const resp = moviePlayer.getPlayerResponse();
            if (resp && resp.videoDetails && resp.videoDetails.videoId === videoId) {
                playerResponse = resp;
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

    if (!playerResponse || !playerResponse.streamingData) {
        return {
            isYouTube: true,
            videoId,
            error: 'Could not extract streamingData from YouTube page'
        };
    }

    const details = playerResponse.videoDetails || {};
    const sd = playerResponse.streamingData || {};

    return {
        isYouTube:       true,
        videoId,
        title:           details.title || 'YouTube Video',
        durationSeconds: Number(details.lengthSeconds) || 0,
        playerJsUrl:     getPlayerJsUrl(),
        formats:         sanitizeFormatList(sd.formats),
        adaptiveFormats: sanitizeFormatList(sd.adaptiveFormats)
    };
})();
