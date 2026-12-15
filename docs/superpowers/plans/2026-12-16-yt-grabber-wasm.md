# Experimental YouTube Grabber & FFmpeg WASM Muxer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an experimental YouTube video/audio Grabber (144p–4K, 60fps, Audio-Only) to CzDM using MV3 `world: 'MAIN'` probing, sandboxed `base.js` cipher/`n` resolution, passive `webRequest` `pot` capture, dual-stream IndexedDB downloading, and local `@ffmpeg/core` WASM remuxing inside the offscreen document.

**Architecture:** `yt_page_probe.js` extracts `streamingData` and `playerJsUrl` from active YouTube tabs (`world: 'MAIN'`); `background.js` (with `yt_cipher.js` + `webRequest` `pot` cache) resolves stream URLs via an isolated MV3 sandbox iframe (`yt_sandbox.html` inside `offscreen.html`), downloads paired video/audio streams concurrently into IndexedDB (`${id}:v` and `${id}:a`), and remuxes them (`-c copy`) via `@ffmpeg/core@0.12.10` UMD inside `ffmpeg_worker.js` spawned by `offscreen.js` into OPFS for `chrome.downloads.download`.

**Tech Stack:** Chrome Extensions Manifest V3, Vanilla JS (ES2022+), `@ffmpeg/core@0.12.10` UMD single-threaded WASM, Web Workers, MV3 Sandbox iframe, IndexedDB, OPFS, Node.js `v26.7.0`.

**Spec:** [docs/superpowers/specs/2026-12-16-yt-grabber-wasm-design.md](../specs/2026-12-16-yt-grabber-wasm-design.md)

## Global Constraints

- Experimental branch `exp/yt-grabber` only; never break existing standard (non-YouTube) Grabber scans or single-URL HTTP downloads.
- Zero-build unpacked runtime: no bundler required at runtime; copy `@ffmpeg/core@0.12.10` `dist/umd/ffmpeg-core.js` and `dist/umd/ffmpeg-core.wasm` locally into `vendor/`.
- MV3 CSP on extension pages: `"script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'self';"`; dynamic `new Function` execution for `base.js` cipher/`n` transforms is strictly isolated inside `"sandbox": { "pages": ["yt_sandbox.html"] }` with zero `chrome.*` API access.
- Preserve all security hardening from `main`: `sender.id === chrome.runtime.id && !sender.tab` on `background.js`/`offscreen.js` listeners, `isValidHttpUrl` allowlist, `sanitizeFilename`, sanitized history URLs, closed Shadow DOM in `injector.js`.
- WASM `MEMFS` hygiene: always call `core.reset()` before/after `exec()`, delete `/in_v.*`, `/in_a.*`, and `/out.*` in `finally`, and display an informational >800 MB warning badge in UI.

## Review Focus

1. **YouTube SPA navigation stale `ytInitialPlayerResponse`:** Navigating between videos on YouTube leaves stale initial globals (`videoDetails.videoId !== currentVideoId`); `yt_page_probe.js` must prefer `movie_player.getPlayerResponse()` and fall back to `/youtubei/v1/player` when `videoId` mismatches.
2. **Unrecognized `base.js` cipher/`n` pattern:** When YouTube rotates `base.js` and extraction fails, `resolve_yt_streams` must not throw unhandled errors—it must return any usable progressive/direct streams (e.g. `360p`) alongside a clear diagnostic warning.
3. **IndexedDB garbage collector vs `:v`/`:a` keys:** `runGarbageCollector()` iterates `chunks` keys; it must strip trailing `:(v|a)$` before checking `tasks.has(baseId)` so active dual-stream YouTube chunks are not deleted on restart.
4. **WASM `exec()` non-zero exit / OOM:** When `ffmpeg-core` exits non-zero or throws, `ffmpeg_worker.js` must unlink temp `FS` files in `finally`, reset/recycle the worker, and `offscreen.js` must emit `{ action: 'assembly_report', success: false, error }` so `assemblyQueue` never deadlocks.
5. **Expired YouTube signed stream URLs on resume:** Stream URLs expire (`expire=` query parameter); resuming an expired `yt_muxed` task (or getting 403 past expiry) must fail cleanly with `"YouTube stream URL expired — re-scan video to download"` without corrupting stored chunks.

---

### File Structure Map

- **Create:**
  - `vendor/ffmpeg-core.js`, `vendor/ffmpeg-core.wasm` — Local `@ffmpeg/core@0.12.10` UMD single-threaded runtime.
  - `yt_sandbox.html`, `yt_sandbox.js` — MV3 sandboxed evaluator for extracted `base.js` signature and `n`-transform functions.
  - `yt_cipher.js` — Pure helper module (`importScripts` in `background.js`): YouTube URL detection, `signatureCipher` parser, `base.js` `sig`/`n` function extractor, format deduplication & video+audio pairing, expired URL check.
  - `yt_page_probe.js` — `world: 'MAIN'` tab probe extracting YouTube `streamingData`, `playerJsUrl`, `videoId`, `title`, `durationSeconds`.
  - `ffmpeg_worker.js` — Local Web Worker loading `vendor/ffmpeg-core.js`, performing `-c copy` muxing in `MEMFS`, returning transferable output buffer.
- **Modify:**
  - `manifest.json` — Add `"webRequest"`, `"content_security_policy"`, `"sandbox"`.
  - `offscreen.html`, `offscreen.js` — Embed `<iframe id="ytSandboxFrame" src="yt_sandbox.html">`, handle `eval_yt_cipher` sandbox RPC and `assemble_yt_mux` via `ffmpeg_worker.js` + OPFS.
  - `background.js` — Load `yt_cipher.js`, add passive `webRequest` `pot` cache, `resolve_yt_streams` & `add_yt_task` handlers, dual-stream (`videoStream`/`audioStream` with `:v`/`:a` IDB storage) download/pause/resume/cleanup/GC, and `assemble_yt_mux` trigger.
  - `popup.html`, `popup.js`, `style.css` — YouTube Grabber UI card + quality selector rows (with >800 MB warning) and Dashboard `[YT ...]` / `MUXING…` badge.

---

### Task 1: MV3 Manifest, Vendor `@ffmpeg/core` & Sandbox Evaluator

**Files:**
- Create: `vendor/ffmpeg-core.js`, `vendor/ffmpeg-core.wasm`
- Create: `yt_sandbox.html`, `yt_sandbox.js`
- Modify: `manifest.json:8-51`

**Interfaces:**
- Produces:
  - `manifest.json` exposing `"webRequest"`, `"content_security_policy"`, and `"sandbox": { "pages": ["yt_sandbox.html"] }`.
  - `yt_sandbox.js` accepting `window.postMessage` `{ id, type: 'eval_cipher', sigCode, sigHelperName, nCode, items: [{ index, s, n }] }` (only when `event.source === window.parent && event.origin.startsWith('chrome-extension://')`) and replying `{ id, ok, results: [{ index, sig, n }], error? }`.

- [ ] **Step 1: Write verification test for manifest config, vendor files, and sandbox evaluator**
  - Create scratch test in `scratch/test_task1_yt.js` verifying:
    - `manifest.json` has `"webRequest"`, `content_security_policy.extension_pages` containing `'wasm-unsafe-eval'` and `worker-src 'self'`, and `sandbox.pages` containing `"yt_sandbox.html"`.
    - `vendor/ffmpeg-core.js` and `vendor/ffmpeg-core.wasm` exist and are non-empty.
    - `yt_sandbox.js` rejects messages from non-parent / `https://evil.com` origins and evaluates valid `{ sigCode, nCode, items }` returning `{ ok: true, results }`.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `node "...\scratch\test_task1_yt.js"` -> Expected: FAIL (files missing / manifest missing fields).
- [ ] **Step 3: Copy `@ffmpeg/core@0.12.10` UMD assets to `vendor/`, update `manifest.json`, and create `yt_sandbox.html` + `yt_sandbox.js`**
  - Copy `dist/umd/ffmpeg-core.js` and `dist/umd/ffmpeg-core.wasm` into `vendor/`.
  - Update `manifest.json` with `"webRequest"`, `"content_security_policy"`, and `"sandbox"`.
  - Implement `yt_sandbox.html` (loads `yt_sandbox.js`) and `yt_sandbox.js` (strict `event.source === window.parent && event.origin.startsWith('chrome-extension://')` check, compiles `sigFn` & `nFn` with `new Function`, processes `items`, replies via `event.source.postMessage(..., event.origin)`).
- [ ] **Step 4: Run `node --check yt_sandbox.js` and verification test**
  - Expected: PASS (`TASK 1 YT VERIFICATION PASSED`).
- [ ] **Step 5: Commit**
  - `git add manifest.json yt_sandbox.html yt_sandbox.js vendor/ffmpeg-core.js vendor/ffmpeg-core.wasm`
  - `git commit -m "feat(yt-exp): add ffmpeg core vendor assets, MV3 CSP/sandbox config, and cipher sandbox"`

---

### Task 2: YouTube Cipher Extractor & Format Pairer (`yt_cipher.js`)

**Files:**
- Create: `yt_cipher.js`

**Interfaces:**
- Produces (attached globally / exported when `module?.exports` exists):
  - `isYouTubeWatchUrl(rawUrl) -> boolean`
  - `extractYouTubeVideoId(rawUrl) -> string | null`
  - `parseSignatureCipher(cipherStr) -> { url: string, s: string, sp: string } | null`
  - `extractCipherFunctions(playerJsText) -> { sigCode: string | null, sigHelperName: string | null, nCode: string | null }`
  - `pairYouTubeFormats(probeData) -> { items: Array<YtStreamOption>, warning: string | null }`
  - `isStreamUrlExpired(rawUrl, bufferSec?) -> boolean`
  - `buildYouTubeFilename(title, qualityLabel, ext) -> string`

- [ ] **Step 1: Write failing tests in `scratch/test_task2_yt.js`**
  - Test `isYouTubeWatchUrl` / `extractYouTubeVideoId` for `watch?v=...`, `/shorts/...`, `m.youtube.com`, and non-watch URLs (`youtube.com/`, `https://evil.com/watch?v=123`).
  - Test `parseSignatureCipher` for `s=...&sp=sig&url=https%3A%2F%2F...` and missing `sp` defaulting to `'signature'`.
  - Test `extractCipherFunctions` against realistic `base.js` fixtures containing split/reverse/splice helper object + `n`-transform function, AND against an unrecognized `base.js` returning `{ sigCode: null, nCode: null }` cleanly without throwing.
  - Test `pairYouTubeFormats` matching:
    - `video/mp4` (`1080p60` H.264, `2160p` AV1) paired with `audio/mp4` (`mp4a`, `itag 140`) -> `outputExt: 'mp4'`.
    - `video/webm` (`1440p` VP9) paired with `audio/webm` (`opus`) -> `outputExt: 'webm'`.
    - Cross-codec fallback (`video/mp4` + `audio/webm` when no `m4a` available) -> `outputExt: 'mkv'`.
    - Audio-only tracks (`m4a`, `opus`) + legacy progressive `formats` (`360p`) included with `requiresMux: false`.
  - Test `isStreamUrlExpired` with past vs future `expire=` query parameter.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `node "...\scratch\test_task2_yt.js"` -> Expected: FAIL (`Cannot find module '.../yt_cipher.js'`).
- [ ] **Step 3: Implement `yt_cipher.js`**
  - Implement all interface functions cleanly in vanilla JS (compatible with both `importScripts('yt_cipher.js')` in MV3 Service Worker and `require('./yt_cipher.js')` in Node tests).
  - Include balanced-brace block extraction helper for `n`-transform functions and multiple regex patterns for `sig` decipher functions in `base.js`.
- [ ] **Step 4: Run `node --check yt_cipher.js` and `test_task2_yt.js`**
  - Expected: PASS (`TASK 2 YT VERIFICATION PASSED`).
- [ ] **Step 5: Commit**
  - `git add yt_cipher.js`
  - `git commit -m "feat(yt-exp): add YouTube cipher parser, format pairer, and expiry checks"`

---

### Task 3: YouTube Page Probe (`yt_page_probe.js`)

**Files:**
- Create: `yt_page_probe.js`

**Interfaces:**
- Produces: self-executing IIFE returning `{ isYouTube: boolean, videoId?, title?, durationSeconds?, playerJsUrl?, formats?, adaptiveFormats?, error? }` when executed via `chrome.scripting.executeScript({ target, world: 'MAIN', files: ['yt_page_probe.js'] })`.

- [ ] **Step 1: Write failing tests in `scratch/test_task3_yt.js`**
  - Test 1: Non-YouTube `location.hostname` returns `{ isYouTube: false }`.
  - Test 2: Watch URL reads `#movie_player.getPlayerResponse()` cleanly when `videoDetails.videoId` matches URL.
  - Test 3: SPA navigation scenario where `window.ytInitialPlayerResponse` has a stale `videoId` and `#movie_player` is absent -> falls back to `fetch('/youtubei/v1/player?key=...')` using `window.ytcfg.data_` and returns the fresh video's `streamingData`!
  - Test 4: `/shorts/<id>` URL extracts `videoId` properly and finds `playerJsUrl` from `<script src=".../base.js">` when `ytcfg` omits `PLAYER_JS_URL`.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `node "...\scratch\test_task3_yt.js"` -> Expected: FAIL (`ENOENT` `yt_page_probe.js`).
- [ ] **Step 3: Implement `yt_page_probe.js`**
  - Implement SPA-aware async IIFE checking `location.hostname`, extracting `videoId`, reading `movie_player.getPlayerResponse()` -> `ytInitialPlayerResponse` -> `/youtubei/v1/player` fallback, extracting `playerJsUrl`, and returning sanitized plain JSON objects (`formats`, `adaptiveFormats`, `title`, `durationSeconds`).
- [ ] **Step 4: Run `node --check yt_page_probe.js` and `test_task3_yt.js`**
  - Expected: PASS (`TASK 3 YT VERIFICATION PASSED`).
- [ ] **Step 5: Commit**
  - `git add yt_page_probe.js`
  - `git commit -m "feat(yt-exp): add SPA-aware YouTube page probe script"`

---

### Task 4: Offscreen Sandbox Bridge & FFmpeg WASM Mux Worker

**Files:**
- Create: `ffmpeg_worker.js`
- Modify: `offscreen.html:1-8`
- Modify: `offscreen.js:1-159`

**Interfaces:**
- Consumes: `vendor/ffmpeg-core.js`, `vendor/ffmpeg-core.wasm`, `yt_sandbox.html`
- Produces:
  - `offscreen.js` `onMessage` actions:
    - `'eval_yt_cipher'` (returns `true` async `sendResponse({ ok, results, error })`)
    - `'assemble_yt_mux'` (`{ taskId, filename, videoExt, audioExt, outputExt }`) -> reads `${taskId}:v` & `${taskId}:a` with contiguous offset checks, muxes via `ffmpeg_worker.js`, writes OPFS `czdm_${taskId}.bin`, computes CRC32, emits `{ action: 'assembly_report', taskId, success, blobUrl, crc32 }`.
  - `ffmpeg_worker.js` Web Worker loading `vendor/ffmpeg-core.js` via `importScripts`, running `core.reset()`, `FS.writeFile`, `core.exec(...)`, unlinking temp files in `finally`, and transferring output `ArrayBuffer`.

- [ ] **Step 1: Write failing tests in `scratch/test_task4_yt.js`**
  - Test 1 (`offscreen.js` `eval_yt_cipher`): rejects messages from wrong `event.origin` (`https://evil.com`) or wrong `event.source`, resolves matching sandbox reply, and times out cleanly after 5s if sandbox unresponsive.
  - Test 2 (`offscreen.js` `assemble_yt_mux`): rejects chunk gap/overlap on `${taskId}:v` or `${taskId}:a` with `Chunk integrity mismatch` and sends `assembly_report` `{ success: false }`.
  - Test 3 (`ffmpeg_worker.js`): mock `createFFmpegCore` verifying `-c copy -movflags +faststart` args for `.mp4`, verifying `FS.unlink` runs in `finally` even when `core.exec` returns non-zero exit code (`1`), and verifying `core.reset()` is called.
  - Test 4 (real `@ffmpeg/core` sanity check): load `vendor/ffmpeg-core.js` inside a Worker-like VM / harness with real `vendor/ffmpeg-core.wasm` bytes and verify `createFFmpegCore` instantiates and `core.exec('-version') === 0`!
- [ ] **Step 2: Run test to verify it fails**
  - Run: `node "...\scratch\test_task4_yt.js"` -> Expected: FAIL (`ffmpeg_worker.js` missing / `eval_yt_cipher` unsupported).
- [ ] **Step 3: Implement `ffmpeg_worker.js` and update `offscreen.html` + `offscreen.js`**
  - `offscreen.html`: add `<iframe id="ytSandboxFrame" src="yt_sandbox.html" style="display:none"></iframe>`.
  - `ffmpeg_worker.js`: initialize `createFFmpegCore({ locateFile: f => new URL('/vendor/' + f, self.location.origin).href })` lazily, handle `mux` message, run `exec`, unlink inputs & output in `finally`, handle error cleanup and worker recovery.
  - `offscreen.js`: add `evalInSandbox(payload)` with `iframe.contentWindow` + `event.origin === 'null'` + timeout guard, `readIDBStreamChunks(storageId)` with contiguous `expectedOffset` verification, and `processYouTubeMux(msg)` sending buffers to `ffmpeg_worker.js`, writing OPFS `czdm_${taskId}.bin`, computing CRC32, and sending `assembly_report`.
- [ ] **Step 4: Run `node --check ffmpeg_worker.js`, `node --check offscreen.js`, and `test_task4_yt.js`**
  - Expected: PASS (`TASK 4 YT VERIFICATION PASSED`).
- [ ] **Step 5: Commit**
  - `git add ffmpeg_worker.js offscreen.html offscreen.js`
  - `git commit -m "feat(yt-exp): add ffmpeg WASM mux worker and sandbox cipher bridge in offscreen"`

---

### Task 5: Dual-Stream Downloader, `pot` Cache & Assembly Integration (`background.js`)

**Files:**
- Modify: `background.js:1-60`, `90-180`, `290-330`, `620-760`, `920-1280`, `1340-1490`

**Interfaces:**
- Consumes: `yt_cipher.js` (`importScripts('yt_cipher.js')`), `offscreen.js` (`eval_yt_cipher`, `assemble_yt_mux`)
- Produces in `background.js`:
  - `chrome.webRequest.onBeforeRequest` listener populating bounded `potCache` (`Map` keyed by `${tabId}:${videoId}` and fallback `videoId`, 30 min TTL).
  - `chrome.runtime.onMessage` actions:
    - `'resolve_yt_streams'` (`{ tabId, probeData }`) -> returns `true`, async `sendResponse({ ok, title, durationSeconds, videoId, items, warning, error })`.
    - `'add_yt_task'` (`{ item, title, videoId }`) -> queues `task.type = 'yt_muxed'` with `videoStream` (`:v`) and `audioStream` (`:a`) (or standard single-stream if `!item.requiresMux`).
  - Extended `startDownload`, `downloadThread(..., streamObj)`, `saveState`, `restoreState`, `cleanupDB`, `runGarbageCollector`, and `processAssemblyQueue` supporting both regular and `yt_muxed` tasks.

- [ ] **Step 1: Write failing tests in `scratch/test_task5_yt.js`**
  - Test 1 (`potCache`): `webRequest.onBeforeRequest` on `https://rr1---sn.googlevideo.com/videoplayback?id=o-ABC&pot=LIVE_POT_123&docid=vid1` caches `pot` and `resolve_yt_streams` attaches `&pot=LIVE_POT_123` to resolved URLs missing `pot`.
  - Test 2 (`resolve_yt_streams`): parses `signatureCipher` + `n` via `eval_yt_cipher` mock, returns paired formats; when `base.js` pattern fails, still returns unencrypted `formats` (`360p`) with diagnostic `warning` instead of crashing.
  - Test 3 (`yt_muxed` dual-stream lifecycle):
    - `add_yt_task` creates `videoStream` (`:v`) and `audioStream` (`:a`).
    - `saveState` + `restoreState` preserve `flushed` offsets on both `videoStream.threadStates` and `audioStream.threadStates`, and recalculate `task.loaded = videoStream.loaded + audioStream.loaded`.
    - Abort rolls back `current = flushed` cleanly on both sub-streams with zero IDB leakage.
    - Completing both sub-streams calls `assemble_yt_mux` with `{ taskId, filename, videoExt, audioExt, outputExt }`.
  - Test 4 (`cleanupDB` & `runGarbageCollector`): `cleanupDB(id)` deletes `id`, `id:v`, and `id:a`; `runGarbageCollector` keeps `id:v` and `id:a` while `tasks.has(id)` is true and deletes them once `id` is removed!
  - Test 5 (`isStreamUrlExpired` on resume): resuming a `yt_muxed` task whose stream `expire=` timestamp is in the past fails cleanly with `"YouTube stream URL expired — re-scan video to download"`.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `node "...\scratch\test_task5_yt.js"` -> Expected: FAIL (`resolve_yt_streams` / `add_yt_task` not implemented).
- [ ] **Step 3: Implement YouTube stream resolution, `pot` cache, and dual-stream engine in `background.js`**
  - Add `importScripts('yt_cipher.js')` (guarded with `if (typeof importScripts === 'function')` so Node VM tests can also load `yt_cipher.js` explicitly).
  - Add `potCache` + `chrome.webRequest.onBeforeRequest` listener.
  - Add `handleResolveYtStreams(msg, sendResponse)` and `queueYouTubeMuxTask(msg)`.
  - Extend `startDownload` / `downloadThread` / `spawnNewThreadIfNeeded` / `saveState` / `restoreState` / `cleanupDB` / `runGarbageCollector` / `processAssemblyQueue` for `task.type === 'yt_muxed'`, including `isStreamUrlExpired` validation before starting/resuming a YouTube muxed task.
  - Keep standard HTTP download path untouched when `task.type !== 'yt_muxed'`.
- [ ] **Step 4: Run `node --check background.js`, `test_task5_yt.js`, AND existing `verify_all.js` regression suite**
  - Expected: PASS (`TASK 5 YT VERIFICATION PASSED` and `ALL VERIFICATION CHECKS PASSED`).
- [ ] **Step 5: Commit**
  - `git add background.js`
  - `git commit -m "feat(yt-exp): add dual-stream downloader, webRequest pot cache, and WASM mux dispatch"`

---

### Task 6: Grabber YouTube Resolution UI & Dashboard Badges (`popup.html`, `popup.js`, `style.css`)

**Files:**
- Modify: `popup.html:74-116` (optional YouTube summary header container inside `#grabberResults`)
- Modify: `popup.js:465-550`, `985-1155`
- Modify: `style.css` (add clean styling for `.yt-header-card`, `.yt-badge`, `.yt-warn-badge`)

**Interfaces:**
- Consumes: `yt_page_probe.js` (`world: 'MAIN'`), `background.js` (`resolve_yt_streams`, `add_yt_task`, `add_task`), `task.type`, `task.muxMeta`.

- [ ] **Step 1: Write failing tests in `scratch/test_task6_yt.js`**
  - Test 1: `performScan()` on non-YouTube URL (`https://example.com`) runs `content.js` without `world: 'MAIN'` (`yt_page_probe.js`).
  - Test 2: `performScan()` on YouTube watch URL (`https://www.youtube.com/watch?v=abc12345678`) injects `yt_page_probe.js` with `world: 'MAIN'`, calls `resolve_yt_streams`, renders YouTube header + quality rows, and shows `> 800 MB (High WASM RAM)` badge when combined size > 800 MB.
  - Test 3: Clicking Download on a muxed quality item sends `add_yt_task`, while clicking Download on Audio-Only / 360p Direct sends `add_task` (or `add_yt_task` single-stream) cleanly without spawning WASM.
  - Test 4: `updateTaskRow()` displays `MUXING…` when `task.type === 'yt_muxed' && task.status === 'assembling'`.
- [ ] **Step 2: Run test to verify it fails**
  - Run: `node "...\scratch\test_task6_yt.js"` -> Expected: FAIL (`performScan` does not branch to `yt_page_probe.js` yet).
- [ ] **Step 3: Update `popup.html`, `style.css`, and `popup.js`**
  - Add `#ytGrabHeader` banner inside `#grabberResults` (hidden by default for standard pages).
  - Add `isYouTubeTabUrl(url)` check in `popup.js` `performScan()`; run `yt_page_probe.js` (`world: 'MAIN'`) -> `resolve_yt_streams` -> `renderYouTubeGrab(response)`.
  - Update `applyCurrentFilter()`, `downloadSelectedBtn.onclick`, `grabList` click selection (note: checking sizes via `check_url` is skipped for pre-resolved YouTube items since their sizes/metadata are already provided by `resolve_yt_streams`!), and `updateTaskRow()` for `yt_muxed` `MUXING…` status.
- [ ] **Step 4: Run `node --check` on all JS files, `test_task6_yt.js`, and full `verify_all.js` regression suite**
  - Expected: PASS across all tests (`exit 0`).
- [ ] **Step 5: Commit**
  - `git add popup.html popup.js style.css`
  - `git commit -m "feat(yt-exp): add YouTube resolution picker UI and muxing status in Grabber and Dashboard"`

---

### Final Self-Review Checklist (Plan vs Spec)
- [x] Spec §5.1 `manifest.json` -> Task 1
- [x] Spec §5.2 `yt_page_probe.js` -> Task 3
- [x] Spec §5.3 `yt_cipher.js` + `yt_sandbox.html` + `webRequest` `pot` cache -> Tasks 1, 2, 4, 5
- [x] Spec §5.4 Pairing, dual-stream task model, `:v`/`:a` IDB isolation, GC & expiry -> Tasks 2, 5
- [x] Spec §5.5 `ffmpeg_worker.js` + `@ffmpeg/core` UMD + `offscreen.js` -> Tasks 1, 4
- [x] Spec §5.6 Grabber & Dashboard UI -> Task 6
- [x] All 5 Review Focus items explicitly tested in Tasks 2, 3, 4, 5.
