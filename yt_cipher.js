(function (globalScope) {
    'use strict';

    const YT_HOSTS = new Set([
        'youtube.com',
        'www.youtube.com',
        'm.youtube.com',
        'music.youtube.com',
        'youtu.be'
    ]);

    function extractYouTubeVideoId(rawUrl) {
        if (!rawUrl || typeof rawUrl !== 'string') return null;
        try {
            const u = new URL(rawUrl.trim());
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
            const host = u.hostname.toLowerCase();
            if (!YT_HOSTS.has(host)) return null;

            if (host === 'youtu.be') {
                const seg = u.pathname.split('/').filter(Boolean)[0] || '';
                return /^[a-zA-Z0-9_-]{6,20}$/.test(seg) ? seg : null;
            }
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

    function isYouTubeWatchUrl(rawUrl) {
        return extractYouTubeVideoId(rawUrl) !== null;
    }

    function parseSignatureCipher(cipherStr) {
        if (!cipherStr || typeof cipherStr !== 'string') return null;
        try {
            const params = new URLSearchParams(cipherStr);
            const url = params.get('url');
            const s = params.get('s');
            const sp = params.get('sp') || 'signature';
            if (!url || !s) return null;
            return { url, s, sp };
        } catch (e) {
            return null;
        }
    }

    // Extract balanced { ... } block starting at openBraceIdx, skipping strings/comments
    function extractBalancedBraces(src, openBraceIdx) {
        if (openBraceIdx < 0 || src[openBraceIdx] !== '{') return null;
        let depth = 0;
        let inSingle = false;
        let inDouble = false;
        let inTemplate = false;
        let inLineComment = false;
        let inBlockComment = false;
        let escaped = false;

        for (let i = openBraceIdx; i < src.length; i++) {
            const ch = src[i];
            const next = src[i + 1];

            if (inLineComment) {
                if (ch === '\n') inLineComment = false;
                continue;
            }
            if (inBlockComment) {
                if (ch === '*' && next === '/') {
                    inBlockComment = false;
                    i++;
                }
                continue;
            }
            if (inSingle) {
                if (!escaped && ch === "'") inSingle = false;
                escaped = !escaped && ch === '\\';
                continue;
            }
            if (inDouble) {
                if (!escaped && ch === '"') inDouble = false;
                escaped = !escaped && ch === '\\';
                continue;
            }
            if (inTemplate) {
                if (!escaped && ch === '`') inTemplate = false;
                escaped = !escaped && ch === '\\';
                continue;
            }

            if (ch === '/' && next === '/') {
                inLineComment = true;
                i++;
                continue;
            }
            if (ch === '/' && next === '*') {
                inBlockComment = true;
                i++;
                continue;
            }
            if (ch === "'") { inSingle = true; escaped = false; continue; }
            if (ch === '"') { inDouble = true; escaped = false; continue; }
            if (ch === '`') { inTemplate = true; escaped = false; continue; }

            if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    return src.slice(openBraceIdx, i + 1);
                }
            }
        }
        return null;
    }

    function escapeRegExp(str) {
        return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function findNamedFunctionDecl(src, fnName) {
        if (!fnName) return null;
        const esc = escapeRegExp(fnName);
        const patterns = [
            new RegExp(`\\bfunction\\s+${esc}\\s*\\(([^)]*)\\)\\s*\\{`),
            new RegExp(`(?:\\bvar|\\blet|\\bconst|,|;)\\s*${esc}\\s*=\\s*function\\s*\\(([^)]*)\\)\\s*\\{`),
            new RegExp(`^\\s*${esc}\\s*=\\s*function\\s*\\(([^)]*)\\)\\s*\\{`, 'm')
        ];
        for (const re of patterns) {
            const m = re.exec(src);
            if (!m) continue;
            const braceIdx = m.index + m[0].length - 1;
            const body = extractBalancedBraces(src, braceIdx);
            if (body) {
                return { params: m[1], body, fullCode: `function ${fnName}(${m[1]})${body}` };
            }
        }
        return null;
    }

    function extractSigDecipher(playerJs) {
        const sigHeaderPatterns = [
            /(?:\bvar|\blet|\bconst)\s+([a-zA-Z0-9_$]+)\s*=\s*function\(([a-zA-Z0-9_$]+)\)\s*\{\s*\2\s*=\s*\2\.split\(["']{2}\)/,
            /\bfunction\s+([a-zA-Z0-9_$]+)\(([a-zA-Z0-9_$]+)\)\s*\{\s*\2\s*=\s*\2\.split\(["']{2}\)/,
            /([a-zA-Z0-9_$]+)\s*=\s*function\(([a-zA-Z0-9_$]+)\)\s*\{\s*\2\s*=\s*\2\.split\(["']{2}\)/
        ];

        for (const re of sigHeaderPatterns) {
            const m = re.exec(playerJs);
            if (!m) continue;
            const param = m[2];
            const braceIdx = playerJs.indexOf('{', m.index);
            const body = extractBalancedBraces(playerJs, braceIdx);
            if (!body || !body.includes('.join(')) continue;

            // Locate referenced helper object (e.g., Ab.r3(a, 1))
            let helperDecl = '';
            let sigHelperName = null;
            const helperMatches = [...body.matchAll(/\b([a-zA-Z0-9_$]+)\.[a-zA-Z0-9_$]+\(/g)]
                .map(x => x[1])
                .filter(name => name !== param);

            for (const cand of helperMatches) {
                const escCand = escapeRegExp(cand);
                const hPatterns = [
                    new RegExp(`(?:\\bvar|\\blet|\\bconst|,|;)\\s*${escCand}\\s*=\\s*\\{`),
                    new RegExp(`^\\s*${escCand}\\s*=\\s*\\{`, 'm')
                ];
                let hm = null;
                for (const hRe of hPatterns) {
                    hm = hRe.exec(playerJs);
                    if (hm) break;
                }
                if (hm) {
                    const hBrace = hm.index + hm[0].length - 1;
                    const hObj = extractBalancedBraces(playerJs, hBrace);
                    if (hObj) {
                        sigHelperName = cand;
                        helperDecl = `var ${cand} = ${hObj};`;
                        break;
                    }
                }
            }

            const sigCode = `${helperDecl}${helperDecl ? '\n' : ''}var __sigFn = function(${param})${body};`;
            return { sigCode, sigHelperName };
        }
        return { sigCode: null, sigHelperName: null };
    }

    function extractNTransform(playerJs) {
        // Strategy A: lookup via .get("n"))&&(b=fn(b) or fn[idx](b)
        const callRe = /\.[gs]et\(["']n["']\)\)\s*&&\s*\([a-zA-Z0-9_$]+\s*=\s*([a-zA-Z0-9_$]+)(?:\[(\d+)\])?\(/;
        const callMatch = callRe.exec(playerJs);
        if (callMatch) {
            let fnName = callMatch[1];
            if (callMatch[2] !== undefined) {
                const arrRe = new RegExp(`(?:\\bvar|\\blet|\\bconst)\\s+${escapeRegExp(fnName)}\\s*=\\s*\\[([^\\]]+)\\]`);
                const arrMatch = arrRe.exec(playerJs);
                if (arrMatch) {
                    const elems = arrMatch[1].split(',').map(s => s.trim());
                    fnName = elems[Number(callMatch[2])] || '';
                }
            }
            const decl = findNamedFunctionDecl(playerJs, fnName);
            if (decl) {
                return `${decl.fullCode};\nvar __nFn = ${fnName};`;
            }
        }

        // Strategy B: find enclosing function around enhanced_except_ marker
        const markerIdx = playerJs.indexOf('enhanced_except_');
        if (markerIdx >= 0) {
            const lookbackStart = Math.max(0, markerIdx - 2500);
            const slice = playerJs.slice(lookbackStart, markerIdx);
            const fnRegex = /(?:\bfunction(?:\s+([a-zA-Z0-9_$]+))?\s*\(([^)]*)\)|(?:var|let|const|,|;)\s*([a-zA-Z0-9_$]+)\s*=\s*function\s*\(([^)]*)\))\s*\{/g;
            let match;
            const candidates = [];
            while ((match = fnRegex.exec(slice)) !== null) {
                candidates.push(match);
            }
            for (let i = candidates.length - 1; i >= 0; i--) {
                const cand = candidates[i];
                const absBrace = lookbackStart + cand.index + cand[0].length - 1;
                const body = extractBalancedBraces(playerJs, absBrace);
                if (body && (absBrace + body.length) > markerIdx) {
                    const name = cand[1] || cand[3];
                    const params = cand[2] !== undefined ? cand[2] : cand[4];
                    if (name) {
                        return `function ${name}(${params})${body};\nvar __nFn = ${name};`;
                    }
                    if (params !== undefined) {
                        return `var __nFn = function(${params})${body};`;
                    }
                }
            }
        }
        return null;
    }

    function extractCipherFunctions(playerJsText) {
        if (!playerJsText || typeof playerJsText !== 'string') {
            return { sigCode: null, sigHelperName: null, nCode: null };
        }
        const { sigCode, sigHelperName } = extractSigDecipher(playerJsText);
        const nCode = extractNTransform(playerJsText);
        return { sigCode, sigHelperName, nCode };
    }

    function parseCodecFamily(mimeType) {
        const m = String(mimeType || '').toLowerCase();
        if (m.includes('avc1')) return 'H.264';
        if (m.includes('av01')) return 'AV1';
        if (m.includes('vp9') || m.includes('vp09')) return 'VP9';
        if (m.includes('vp8')) return 'VP8';
        if (m.includes('mp4a')) return 'AAC';
        if (m.includes('opus')) return 'Opus';
        return m.startsWith('audio/') ? 'AUDIO' : 'VIDEO';
    }

    function parseContainer(mimeType) {
        const m = String(mimeType || '').toLowerCase();
        if (m.includes('webm')) return 'webm';
        return 'mp4';
    }

    function estimateFormatBytes(fmt, durationSeconds) {
        const cl = Number(fmt && fmt.contentLength);
        if (Number.isFinite(cl) && cl > 0) return cl;
        const br = Number(fmt && fmt.bitrate);
        const dur = Number(durationSeconds);
        if (Number.isFinite(br) && br > 0 && Number.isFinite(dur) && dur > 0) {
            return Math.round((br * dur) / 8);
        }
        return 0;
    }

    function normalizeStreamEntry(fmt, allowSabr = false) {
        if (!fmt) return null;
        if (fmt.url) {
            return { rawUrl: fmt.url, s: null, sp: null, itag: fmt.itag, isSabr: false };
        }
        const cipherStr = fmt.signatureCipher || fmt.cipher;
        if (cipherStr) {
            const parsed = parseSignatureCipher(cipherStr);
            if (parsed) {
                return { rawUrl: parsed.url, s: parsed.s, sp: parsed.sp, itag: fmt.itag, isSabr: false };
            }
        }
        if (allowSabr && fmt.itag && String(fmt.mimeType || '').includes('/')) {
            return { rawUrl: null, s: null, sp: null, itag: fmt.itag, isSabr: true, formatMeta: fmt };
        }
        return null;
    }

    function pairYouTubeFormats(probeData) {
        const adaptive = Array.isArray(probeData?.adaptiveFormats) ? probeData.adaptiveFormats : [];
        const progressive = Array.isArray(probeData?.formats) ? probeData.formats : [];
        const duration = Number(probeData?.durationSeconds) || 0;
        const hasSabr = !!(probeData?.sabr && probeData.sabr.serverAbrStreamingUrl && probeData.sabr.ustreamerConfig);

        const SURROUND_AUDIO_ITAGS = new Set([256, 258, 327, 328, 380]);
        const audioTracks = [];
        for (const fmt of adaptive) {
            const mime = String(fmt.mimeType || '').toLowerCase();
            if (!mime.startsWith('audio/')) continue;
            const stream = normalizeStreamEntry(fmt, hasSabr);
            if (!stream) continue;
            const container = parseContainer(mime);
            const codec = parseCodecFamily(mime);
            const bitrate = Number(fmt.bitrate) || 0;
            const size = estimateFormatBytes(fmt, duration);
            const channels = Number(fmt.audioChannels) || 0;
            audioTracks.push({
                fmt,
                stream,
                container,
                codec,
                bitrate,
                size,
                isDefaultLang: !(fmt.audioTrack && fmt.audioTrack.audioIsDefault === false),
                isSurround: channels > 2 || SURROUND_AUDIO_ITAGS.has(Number(fmt.itag)),
                isStandardCodec: codec === 'AAC' || codec === 'Opus',
                ext: container === 'webm' ? 'opus' : 'm4a'
            });
        }
        audioTracks.sort((a, b) => {
            if (a.isDefaultLang !== b.isDefaultLang) return a.isDefaultLang ? -1 : 1;
            if (a.isSurround !== b.isSurround) return a.isSurround ? 1 : -1;
            if (a.isStandardCodec !== b.isStandardCodec) return a.isStandardCodec ? -1 : 1;
            return b.bitrate - a.bitrate;
        });

        const bestMp4Audio = audioTracks.find(a => a.container === 'mp4') || null;
        const bestWebmAudio = audioTracks.find(a => a.container === 'webm') || null;
        const bestAnyAudio = audioTracks[0] || null;

        // Deduplicate video tracks by (height, fps, codecLabel) keeping highest bitrate
        const videoMap = new Map();
        for (const fmt of adaptive) {
            const mime = String(fmt.mimeType || '').toLowerCase();
            if (!mime.startsWith('video/')) continue;
            const stream = normalizeStreamEntry(fmt, hasSabr);
            if (!stream) continue;
            const height = Number(fmt.height) || 0;
            if (height <= 0) continue;
            const fps = Number(fmt.fps) || 30;
            const codecLabel = parseCodecFamily(mime);
            const bitrate = Number(fmt.bitrate) || 0;
            const key = `${height}|${fps}|${codecLabel}`;
            const existing = videoMap.get(key);
            if (!existing || bitrate > existing.bitrate) {
                videoMap.set(key, { fmt, stream, height, fps, codecLabel, bitrate });
            }
        }

        const codecOrder = { 'H.264': 0, 'AV1': 1, 'VP9': 2, 'VP8': 3 };
        const muxedItems = [];
        for (const v of videoMap.values()) {
            const videoExt = parseContainer(v.fmt.mimeType);
            const pairedAudio = (videoExt === 'mp4' ? bestMp4Audio : bestWebmAudio) || bestAnyAudio;
            if (!pairedAudio) continue;

            const audioExt = pairedAudio.container === 'webm' ? 'webm' : 'm4a';
            let outputExt;
            if (videoExt === 'mp4' && pairedAudio.container === 'mp4') {
                outputExt = 'mp4';
            } else if (videoExt === 'webm' && pairedAudio.container === 'webm') {
                outputExt = 'webm';
            } else {
                outputExt = 'mkv';
            }

            const qualityLabel = v.fmt.qualityLabel || `${v.height}p${v.fps >= 50 ? v.fps : ''}`;
            const vSize = estimateFormatBytes(v.fmt, duration);
            const totalSize = (vSize > 0 && pairedAudio.size > 0)
                ? (vSize + pairedAudio.size)
                : (vSize || pairedAudio.size || 0);

            muxedItems.push({
                id: `mux_${v.fmt.itag}_${pairedAudio.fmt.itag}`,
                kind: 'muxed',
                requiresMux: true,
                isSabr: !!(v.stream.isSabr || pairedAudio.stream.isSabr),
                itag: v.fmt.itag,
                audioItag: pairedAudio.fmt.itag,
                height: v.height,
                fps: v.fps,
                qualityLabel,
                codecLabel: v.codecLabel,
                audioCodec: pairedAudio.codec,
                videoExt,
                audioExt,
                outputExt,
                size: totalSize,
                videoStream: v.stream,
                audioStream: pairedAudio.stream
            });
        }

        muxedItems.sort((a, b) => {
            if (b.height !== a.height) return b.height - a.height;
            if (b.fps !== a.fps) return b.fps - a.fps;
            return (codecOrder[a.codecLabel] ?? 9) - (codecOrder[b.codecLabel] ?? 9);
        });

        const progressiveItems = [];
        for (const fmt of progressive) {
            const stream = normalizeStreamEntry(fmt);
            if (!stream) continue;
            const ext = parseContainer(fmt.mimeType);
            const height = Number(fmt.height) || 0;
            progressiveItems.push({
                id: `prog_${fmt.itag}`,
                kind: 'progressive',
                requiresMux: false,
                itag: fmt.itag,
                height,
                fps: Number(fmt.fps) || 30,
                qualityLabel: fmt.qualityLabel || (height ? `${height}p` : 'Direct'),
                codecLabel: parseCodecFamily(fmt.mimeType),
                outputExt: ext,
                size: estimateFormatBytes(fmt, duration),
                stream
            });
        }

        const audioOnlyItems = [];
        const pickedAudioExts = new Set();
        for (const a of audioTracks) {
            const outExt = a.container === 'webm' ? 'webm' : 'm4a';
            if (pickedAudioExts.has(outExt)) continue;
            pickedAudioExts.add(outExt);
            const kbps = a.bitrate > 0 ? Math.round(a.bitrate / 1000) : 0;
            audioOnlyItems.push({
                id: `audio_${a.fmt.itag}`,
                kind: 'audio',
                requiresMux: false,
                isSabr: !!a.stream.isSabr,
                itag: a.fmt.itag,
                height: 0,
                fps: 0,
                qualityLabel: kbps ? `Audio ${kbps}kbps` : 'Audio Only',
                codecLabel: a.codec,
                outputExt: outExt,
                size: a.size,
                stream: a.stream
            });
        }

        return {
            items: [...muxedItems, ...progressiveItems, ...audioOnlyItems],
            warning: null
        };
    }

    function isStreamUrlExpired(rawUrl, bufferSec = 60) {
        if (!rawUrl || typeof rawUrl !== 'string') return false;
        try {
            const u = new URL(rawUrl);
            const expStr = u.searchParams.get('expire');
            if (!expStr) return false;
            const exp = Number(expStr);
            if (!Number.isFinite(exp) || exp <= 0) return false;
            const nowSec = Math.floor(Date.now() / 1000);
            return nowSec >= (exp - bufferSec);
        } catch (e) {
            return false;
        }
    }

    function buildYouTubeFilename(title, qualityLabel, ext) {
        const rawTitle = (title && typeof title === 'string') ? title : 'youtube_video';
        let cleanTitle = rawTitle
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
            .replace(/\s+/g, ' ')
            .replace(/^[.\s]+|[.\s]+$/g, '');
        if (!cleanTitle) cleanTitle = 'youtube_video';
        if (cleanTitle.length > 140) cleanTitle = cleanTitle.slice(0, 140).trim();

        const safeQual = (qualityLabel || 'video').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
        const safeExt = (ext || 'mp4').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';
        return `${cleanTitle} [${safeQual}].${safeExt}`;
    }

    const exported = {
        isYouTubeWatchUrl,
        extractYouTubeVideoId,
        parseSignatureCipher,
        extractCipherFunctions,
        pairYouTubeFormats,
        isStreamUrlExpired,
        buildYouTubeFilename
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = exported;
    } else {
        globalScope.CzdmYtCipher = exported;
    }
})(typeof self !== 'undefined' ? self : globalThis);
