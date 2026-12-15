# Experimental YouTube Grabber & FFmpeg WASM Muxer Design (`exp/yt-grabber`)

**Date:** 2026-12-16  
**Branch:** `exp/yt-grabber` (isolated from `main`; never merged into store-published releases)  
**Status:** Draft for review

---

## 1. Intent & Why

CzDM's existing Grabber ([content.js](../../../content.js)) only detects static `http:`/`https:` media links and `<video src>` elements. On YouTube, playback uses `blob:` Media Source Extensions with separated adaptive streams (`adaptiveFormats`) where only legacy 360p (`formats` / `itag 18`) has a single progressive URL, while 480p–4K streams split video and audio, use `signatureCipher`, apply `n`-parameter throttling, and often require a session-bound `poToken` (`pot`).

This design adds an experimental, local-only (unpacked Developer Mode) YouTube extractor and FFmpeg WASM remuxer to CzDM so users can scan a YouTube video tab from Grabber, pick any available resolution (144p through 4K/2160p, 60fps, or Audio-Only), download the paired video and audio streams concurrently using CzDM's multi-threaded IndexedDB downloader, and losslessly mux them (`-c copy`) into a single playable `.mp4`, `.webm`, or `.mkv` file via local `@ffmpeg/core` WASM inside the MV3 offscreen document.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Detect YouTube watch (`/watch?v=...`) and Shorts (`/shorts/...`) pages in Grabber, including after YouTube SPA navigation.
- Display available video resolutions (144p–2160p, fps, codec, container, paired audio status, estimated combined size) plus audio-only formats and legacy direct progressive streams (`360p`).
- Resolve YouTube stream URLs in MV3 using:
  1. `world: 'MAIN'` page probe (`yt_page_probe.js`) reading live `#movie_player.getPlayerResponse()` with SPA fallback fetch to `/youtubei/v1/player`.
  2. Static extractor + isolated MV3 `"sandbox"` iframe (`yt_sandbox.html`) evaluating `base.js` `signatureCipher` deciphering and `n`-parameter transforms (bypassing MV3 extension-page `unsafe-eval` restrictions safely).
  3. Passive `chrome.webRequest.onBeforeRequest` observer on `*://*.googlevideo.com/videoplayback*` capturing live `pot` (`poToken`) per `(tabId, videoId)`.
- Download paired video + audio streams concurrently in [background.js](../../../background.js) under one task (`type: 'yt_muxed'`), storing chunks in IndexedDB under isolated stream keys (`${taskId}:v` and `${taskId}:a`) with full pause/resume/retry/cancel/cleanup support.
- Mux video + audio losslessly (`-c copy`) using single-threaded `@ffmpeg/core` UMD WASM (`vendor/ffmpeg-core.js` + `vendor/ffmpeg-core.wasm`) inside a dedicated local Web Worker (`ffmpeg_worker.js`) spawned by [offscreen.js](../../../offscreen.js), writing the final output to OPFS (`czdm_${taskId}.bin`) and triggering `chrome.downloads.download` with existing deferred cleanup.

### Non-Goals
- Chrome Web Store / Edge Add-ons policy compliance (explicitly local Developer Mode / experimental branch).
- Widevine DRM-encrypted content (movies/rentals) or live-stream DVR/HLS recording.
- Transcoding / re-encoding video or audio (only container stream-copy `-c copy`).
- Multi-video playlist bulk extraction in this first experimental iteration (single active YouTube video per scan).

### Anti-Goals
- Breaking existing non-YouTube Grabber scans or standard single-URL HTTP downloads.
- Loading remote scripts or remote WASM from CDNs (violates MV3 and introduces supply-chain failure).
- Using `eval` or `new Function` directly inside privileged extension pages (`background.js`, `offscreen.js`, `popup.js`).
- Leaving orphaned `:v`/`:a` chunks in IndexedDB or leaking WASM MEMFS buffers after muxing.

---

## 3. Constraints

- **Manifest V3 CSP & Permissions ([manifest.json](../../../manifest.json)):**
  - Add `"webRequest"` permission (passive observer only; no `webRequestBlocking`).
  - Set `"content_security_policy": { "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'self';" }`.
  - Add `"sandbox": { "pages": ["yt_sandbox.html"] }` for isolated evaluation of extracted `base.js` decipher/`n` functions (no `chrome.*` API access in sandbox).
- **Zero-Build Runtime:** Extension continues to load unpacked directly without webpack/vite; `@ffmpeg/core@0.12.10` UMD assets (`ffmpeg-core.js`, `ffmpeg-core.wasm`, ~31 MB uncompressed single-threaded, no `SharedArrayBuffer`/COOP+COEP required) are copied locally into `vendor/`. (If a stripped custom ~7–8 MB `@ffmpeg/core` UMD build with the same `createFFmpegCore` interface is swapped in later, `vendor/` works unchanged.)
- **WASM MEMFS Memory Ceiling:** Emscripten `MEMFS` holds input video, input audio, and muxed output simultaneously (~3× stream size in RAM). `ffmpeg_worker.js` deletes input files from `FS` immediately after `exec()` before reading output, and UI displays a warning badge for paired streams exceeding 800 MB.
- **Security Hardening Preserved:** All existing `main` guarantees remain intact (`sender.id === chrome.runtime.id && !sender.tab` on `background.js`/`offscreen.js`, `isValidHttpUrl` allowlist, `sanitizeFilename`, sanitized history URLs, closed Shadow DOM in `injector.js`).

---

## 4. Approaches Considered

### Muxing Engine
1. **Chosen — Direct `@ffmpeg/core` UMD in local Web Worker (`ffmpeg_worker.js`):** Avoids `@ffmpeg/ffmpeg` wrapper's `blob:` worker creation (which triggers MV3 CSP errors), runs off the `offscreen.html` main thread via `worker-src 'self'`, and supports all codecs (H.264, AV1, VP9 + AAC/Opus) via `-c copy`.
2. **Rejected — `@ffmpeg/ffmpeg` wrapper:** Internal `blob:` worker URL fails strict MV3 `extension_pages` CSP.
3. **Rejected — Pure-JS MP4 remuxer:** Smaller footprint, but cannot mux VP9/Opus `.webm` streams requested by user.

### YouTube URL Resolution
1. **Chosen — Hybrid `world: 'MAIN'` probe + `sandbox` `base.js` decipher/`n`-transform + passive `webRequest` `pot` capture:** Uses authentic browser session data from the active tab, executes `base.js` transforms inside an MV3-sanctioned sandbox iframe, and attaches live BotGuard `poToken` captured from `googlevideo.com` requests.
2. **Rejected — InnerTube mobile client spoofing only (`ANDROID`/`IOS`):** Frequently restricted or blocked without device attestation (`DroidGuard`/`iOSGuard`).

---

## 5. Architecture & Component Contracts

```text
[YouTube Tab (world: 'MAIN')]
  yt_page_probe.js ──► streamingData + playerJsUrl + title + videoId
         │
         ▼
[popup.js (Grabber)] ──(resolve_yt_streams)──► [background.js] ◄── passive pot cache (webRequest)
         │                                           │
         │                                    fetch playerJsUrl, extract sig/n fn
         │                                           │
         │                                           ▼
         │                                    [offscreen.html] ◄─postMessage─► [yt_sandbox.html]
         │                                           │
         ▼ (user picks quality)                      ▼ (resolved videoUrl + audioUrl)
[popup.js] ──(add_yt_task)──► [background.js dual-stream download: ${id}:v & ${id}:a in IDB]
                                                     │
                                             both complete
                                                     ▼
                              [offscreen.js] ──► [ffmpeg_worker.js (vendor/ffmpeg-core.wasm)]
                                                     │
                                             OPFS czdm_${id}.bin + Blob URL + CRC32
                                                     │
                                                     ▼
                              [background.js] ──► chrome.downloads.download + deferred cleanup
```

### 5.1 `manifest.json`
- Add `"webRequest"` to `"permissions"`.
- Add `"content_security_policy"` with `'wasm-unsafe-eval'` and `worker-src 'self'`.
- Add `"sandbox": { "pages": ["yt_sandbox.html"] }`.

### 5.2 YouTube Probe (`yt_page_probe.js`)
- Executed via `chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['yt_page_probe.js'] })`.
- Checks `location.hostname` (`youtube.com`, `www.youtube.com`, `m.youtube.com`, `music.youtube.com`) and extracts `videoId` (`?v=` or `/shorts/<id>`).
- Reads `document.getElementById('movie_player')?.getPlayerResponse?.()` first; if absent or `playerResp.videoDetails?.videoId !== videoId`, checks `window.ytInitialPlayerResponse`, and if still mismatched (SPA navigation), POSTs `/youtubei/v1/player?key=...` using `window.ytcfg?.data_` (`INNERTUBE_API_KEY`, `INNERTUBE_CONTEXT`).
- Extracts `playerJsUrl` from `window.ytcfg?.get?.('PLAYER_JS_URL')` or matching `<script src*="/base.js">` tag.
- Returns `{ isYouTube: true, videoId, title, durationSeconds, playerJsUrl, formats, adaptiveFormats }` (returning `{ isYouTube: false }` on non-YouTube watch pages).

### 5.3 Cipher & `n`-Transform Bridge (`yt_cipher.js` + `yt_sandbox.html` + `yt_sandbox.js`)
- `yt_cipher.js` (loaded via `importScripts` or inline helper in `background.js`):
  - Fetches `https://www.youtube.com${playerJsUrl}` (validating `https://www.youtube.com/...` URL) and caches extracted `{ sigCode, sigHelperName, nCode }` by `playerJsUrl` in memory.
  - Multi-pattern extraction for:
    - Signature decipher function (`a=a.split("")...a.join("")`) and its referenced helper object (`var XY={...}`).
    - `n`-parameter transform function (`b=a.split("")...` / `String.prototype` array transforms referenced from `enhanced_except_...` or `n=` URL builder).
  - Parses query-encoded `signatureCipher` (`url`, `s`, `sp`) into `{ rawUrl, s, sp }` and extracts current `n` query param from every stream URL.
- `offscreen.html` hosts `<iframe id="ytSandboxFrame" src="yt_sandbox.html" style="display:none"></iframe>`.
  - **Origin validation:** `offscreen.js` validates `event.source === sandboxFrame.contentWindow && event.origin === 'null'`; `yt_sandbox.js` validates `event.source === window.parent && event.origin.startsWith('chrome-extension://')`, replying to `event.origin`.
  - Wait/timeout guard (5s) per `eval_cipher` request; rejects cleanly if sandbox fails or throws.
- `background.js` `webRequest` passive cache:
  - `chrome.webRequest.onBeforeRequest` on `*://*.googlevideo.com/videoplayback*` extracts `pot` (and `id` / `tabId`), caching `{ pot, updatedAt }` (TTL 30 min, bounded Map max 50 entries) and attaching `&pot=...` to resolved stream URLs when missing.

### 5.4 Pairing, Format Selection & Task Model (`background.js` & `popup.js`)
- `resolve_yt_streams` handler in `background.js`:
  - Pairs each distinct video format from `adaptiveFormats` (deduplicated by `(height, fps, codecFamily)` preferring highest bitrate per codec: `H.264/avc1`, `AV1/av01`, `VP9/vp9`) with the best compatible audio format (`mp4a` AAC `itag 140` for `video/mp4`, `opus` for `video/webm`, with fallback cross-pairing into `.mkv` output container).
  - Computes output container & ffmpeg mux behavior:
    - `video/mp4` + `audio/mp4` → `.mp4` (`-c copy -movflags +faststart`)
    - `video/webm` + `audio/webm` → `.webm` (`-c copy`)
    - Cross-codec (`video/mp4` + `opus`, or `vp9` + `m4a`) → `.mkv` (`-c copy`)
  - Also exposes **Audio Only** options (`m4a` / `opus` single-stream) and **Direct Progressive** streams (`formats`, e.g., `360p.mp4` single-stream).
- Dual-stream task schema in `background.js` (`add_yt_task`):
  - `task.type = 'yt_muxed'` (or `'standard'` for audio-only / progressive).
  - `task.muxMeta = { videoExt, audioExt, outputExt, qualityLabel, codecLabel }`.
  - `task.videoStream = { url, total, loaded, threads, storageId: task.id + ':v', complete }`.
  - `task.audioStream = { url, total, loaded, threads, storageId: task.id + ':a', complete }`.
  - `task.total = videoStream.total + audioStream.total`; `task.loaded` aggregates `videoStream.loaded + audioStream.loaded`.
  - `downloadThread(task, threadInfo, signal, streamObj)` writes to `streamObj.storageId` (`${task.id}:v` or `${task.id}:a`) while keeping `flushed` rollback, `bwThrottle`, `maxRetries`, and EOF checks identical to single-stream tasks.
  - `saveState()` / `restoreState()` serialize and restore both `videoStream.threadStates` and `audioStream.threadStates` safely.
  - `cleanupDB(taskId)` deletes `[taskId]`, `[taskId + ':v']`, and `[taskId + ':a']` ranges; `runGarbageCollector()` strips `:(v|a)$` before checking `tasks.has(baseId)`.

### 5.5 FFmpeg WASM Worker (`offscreen.js` + `ffmpeg_worker.js` + `vendor/`)
- `offscreen.js` handles `action === 'assemble_yt_mux'`:
  1. Reads and validates contiguous offsets (`chunkOffset === expectedOffset`) from IndexedDB for both `${taskId}:v` and `${taskId}:a` into two `Uint8Array` buffers (avoiding extra copies).
  2. Posts `{ id, action: 'mux', videoData, audioData, videoExt, audioExt, outputExt }` to `ffmpeg_worker.js` using Transferable `ArrayBuffer`s (`[videoData.buffer, audioData.buffer]`).
  3. `ffmpeg_worker.js` lazily initializes `createFFmpegCore({ locateFile: f => chrome.runtime.getURL('vendor/' + f) })` once per worker lifecycle (reused across tasks, terminated on unrecoverable error).
  4. Writes `/in_v.${videoExt}` and `/in_a.${audioExt}` to WASM `FS`, runs `core.exec('-i', inV, '-i', inA, '-c', 'copy', ...(outputExt === 'mp4' ? ['-movflags', '+faststart'] : []), outFile)` (checking non-zero exit code!), immediately `FS.unlink`s `inV` and `inA`, reads `outFile` into `Uint8Array`, `FS.unlink`s `outFile`, and transfers `outBytes.buffer` back to `offscreen.js`.
  5. `offscreen.js` writes `outBytes` to OPFS (`czdm_${taskId}.bin`), computes CRC32, creates `Blob` URL, and sends `assembly_report` to `background.js` — where `chrome.downloads.download` + `onChanged` deferred cleanup runs identically to standard tasks.

### 5.6 Grabber UI (`popup.html` + `popup.js`)
- `performScan()` checks whether active tab is a YouTube watch/shorts URL:
  - Non-YouTube pages run existing `content.js` scan unchanged.
  - YouTube pages run `yt_page_probe.js` (`world: 'MAIN'`), send `resolve_yt_streams` to `background.js`, and render a YouTube header card (title, duration, note if any stream exceeds 800 MB) + selectable stream rows (`[1080p60 • H.264 • MP4 • Muxed]`, `[2160p • AV1 • MP4 • Muxed]`, `[Audio • M4A]`, `[360p • Direct]`, etc.) with size estimates and a Download action that sends `add_yt_task` (or `add_task` for single-stream audio/360p).
- Dashboard task row shows `[YT 1080p]` badge / `MUXING…` status during `assembling`.

---

## 6. Error Handling & Edge Cases

- **YouTube `base.js` cipher pattern change:** If `yt_cipher.js` cannot extract `sig` or `n` functions and streams lack direct usable URLs, return a structured error to Grabber (`"Could not parse YouTube player cipher; progressive 360p may still work"`) while still offering any unencrypted `formats` (`360p`) or direct URLs!
- **Signed URL expiry during pause/retry:** YouTube stream URLs carry an `expire=` Unix timestamp (typically ~6 hours). On resume of a `yt_muxed` task whose `expire` has passed or returns `403`, mark task error with clear message `"YouTube stream URL expired — re-scan video to download"` (never silently corrupting with mismatched stream).
- **WASM OOM / Non-zero exit:** `ffmpeg_worker.js` catches WASM exceptions / non-zero exit codes, cleans all temp files in `FS` in `finally`, terminates and resets the worker instance, and reports `assembly_report` `{ success: false, error }`.
- **Single-stream fallback:** Selecting Audio-Only or 360p Direct uses the standard single-stream pipeline without spawning WASM.

---

## 7. Verification Plan

1. `node --check` across all JS files (`background.js`, `offscreen.js`, `ffmpeg_worker.js`, `yt_cipher.js`, `yt_page_probe.js`, `yt_sandbox.js`, `popup.js`, `content.js`, `injector.js`).
2. Node unit/integration checks:
   - `yt_cipher.js` extraction against realistic `base.js` fixtures (`signatureCipher` + `n`-transform) and `signatureCipher` query parsing.
   - `background.js` dual-stream `${taskId}:v` / `${taskId}:a` state serialization, `restoreState()`, `flushed` rollback, and `cleanupDB()` deleting both sub-streams.
   - `offscreen.js` + `ffmpeg_worker.js` error/gap rejection and real WASM remux smoke test in Node/Chromium if possible, plus manual Chrome unpacked test on real YouTube 1080p/4K videos verifying audio sync, playback, and clean OPFS/IDB disposal.
