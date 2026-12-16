# CzDM — Cyberzilla Download Manager

![Version](https://img.shields.io/badge/version-1.3.2-blue.svg)
![Manifest](https://img.shields.io/badge/Manifest-V3-informational.svg)
![License](https://img.shields.io/badge/license-MIT-green.svg)
![Platform](https://img.shields.io/badge/platform-Chromium-orange.svg)
[![Release](https://img.shields.io/github/v/release/cyberzilla/CZDM)](https://github.com/cyberzilla/CZDM/releases/latest)
[![Available on Edge](https://img.shields.io/badge/Available_on-Edge_Store-blue?logo=microsoftedge)](https://microsoftedge.microsoft.com/addons/detail/enjhnhjjehlhoiianknfnjfncalilfag)

CzDM is an open-source Chromium Manifest V3 download manager with multi-threaded chunk downloads, offset-verified IndexedDB assembly, an active-tab media grabber, and local YouTube `WEB` SABR downloading with in-browser `ffmpeg.wasm` muxing.

Compatible with Google Chrome, Microsoft Edge, Brave, and Opera.

---

## Features

### Core Download Engine
- **Multi-threaded HTTP downloads:** Splits byte-range-capable files into up to 16 parallel threads (`maxThreads`) with dynamic midpoint splitting via `spawnNewThreadIfNeeded`.
- **Contiguous IndexedDB assembly:** Stores chunks keyed by `[taskId, offset]` and verifies strict contiguous byte offsets inside `offscreen.js` before assembling the final Blob via the Offscreen API.
- **Queue and concurrency controls:** Runs 1–10 concurrent downloads (`maxConcurrent`), supports manual queue priority reordering (Move Up / Move Down), and handles single or batch URL imports with clipboard detection.
- **Pause, resume, and retry:** Supports byte-range resume for HTTP downloads, exponential retry backoff (`maxRetries`, 0–5), and safe abort handling so paused or cancelled tasks do not re-enter the retry loop.
- **Bandwidth throttling:** Optional global speed limit (`bandwidthLimit`) applied across active streams.
- **Interception and history:** Configurable file extension filtering and minimum size threshold (`minSizeMB`, 0–5000), optional in-page confirmation prompts, toast notifications, desktop notifications, and a searchable download history with one-click URL copy.
- **Themes:** Light, Dark, Glass, and Auto (system-matched) themes across Dashboard, Grabber, and History views.

### Media Grabber and YouTube SABR Downloader
- **Page media scanning:** Scans the active tab for video, audio, image, and archive URLs with extension filtering and bulk selection.
- **YouTube resolution picker and inline page button:** Probes `ytInitialPlayerResponse` in the page's `MAIN` world, injects a native-styled **CzDM** dropdown button directly into YouTube Watch/Shorts/Music action bars (`yt_button.js`), resolves cipher/throttling challenges (`n` / `s`) via `yt.solver` inside a sandboxed iframe (`yt_sandbox.html`), and queues any video or audio format straight to CzDM.
- **Multi-threaded `WEB` SABR streaming:** Splits YouTube videos 40 seconds or longer across up to 4 concurrent `SabrStream` sessions (`startTimeMs` sharding), tracks `segmentNum` ownership to prevent gaps and duplicates, keeps only one initialization segment (`ftyp` / EBML), runs catch-up passes for boundary gaps, and stream-merges immutable shards in IndexedDB before muxing.
- **True pause and resume on SABR:** Persists completed shards (`sabrMtResume` for multi-thread, `SabrStream` snapshots for single-thread) so paused downloads resume from saved progress rather than restarting from `0 B`.
- **Local `ffmpeg.wasm` muxing:** Remuxes separate video and audio streams (`-c copy -movflags +faststart`) inside a dedicated Web Worker (`ffmpeg_worker.js`) using vendored `ffmpeg-core.wasm` — no external server or native companion binary required.

> **Note on YouTube downloads:** YouTube requires a live BotGuard `poToken` sent inside the tab's own `POST /videoplayback` request. Play the main video (not a pre-roll ad) briefly for 1–2 seconds in Chrome/Edge before downloading if CzDM prompts you for a stream token. On YouTube SABR tasks, `maxThreads` is capped at 4 concurrent sessions to avoid rate limiting.

---

## Installation

### GitHub Releases (Recommended for v1.3.2)
1. Download `CzDM-v1.3.2.zip` and `SHA256SUMS.txt` from the [Latest Release](https://github.com/cyberzilla/CZDM/releases/latest).
2. Extract the archive to a permanent folder (the folder must contain `manifest.json` directly at its root).
3. Open `chrome://extensions` (or `edge://extensions`).
4. Enable **Developer mode**.
5. Click **Load unpacked** and select the extracted folder.

### Microsoft Edge Add-ons Store
Install the store build from [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/enjhnhjjehlhoiianknfnjfncalilfag).

### From Source
```bash
git clone https://github.com/cyberzilla/CZDM.git
```
Load the cloned directory as an unpacked extension using the steps above.

---

## Usage

1. **Dashboard**
   - Click **Add URL** to queue a single link or paste multiple links under **Batch Import**.
   - Use toolbar actions to **Start** (start/resume), **Pause**, **Delete**, reorder priority (**Move Up** / **Move Down**), or **Clear All** finished and errored items.
2. **Grabber**
   - Open a page containing media and switch to the **Grabber** tab.
   - You can also click the **CzDM** button directly below YouTube videos (or on Shorts / YouTube Music) to choose a resolution/audio format without opening the extension popup.
3. **History and Settings**
   - Inspect completed/failed entries, copy source URLs, or clear history from **History**.
   - Adjust theme, intercept extensions, minimum size, `maxConcurrent`, `maxThreads`, `bandwidthLimit`, `maxRetries`, and notifications under the gear icon.

---

## Architecture and Project Layout

```text
CZDM/
├── .github/workflows/
│   └── release.yml          # Syntax checks, MV3 ZIP packaging, and GitHub Release automation
├── img/
│   ├── 16x16.png
│   ├── 32x32.png
│   ├── 48x48.png
│   └── 128x128.png
├── vendor/
│   ├── ffmpeg-core.js       # FFmpeg WebAssembly loader
│   ├── ffmpeg-core.wasm     # Vendored FFmpeg core (~32 MB raw, ~10 MB zipped)
│   ├── sabr.min.js          # Bundled googlevideo SabrStream + protobuf definitions
│   ├── yt-solver-shim.js    # Adapter for yt.solver inside the MV3 sandbox
│   ├── yt.solver.core.min.js
│   └── yt.solver.lib.min.js
├── background.js            # Service worker: queue, HTTP range engine, SABR multithread runner, poToken capture, IndexedDB
├── content.js               # Page scanner for general media grabber
├── ffmpeg_worker.js         # Dedicated worker running FFmpeg WASM remuxing
├── injector.js              # In-page download confirmation prompts and toast notifications
├── manifest.json            # Manifest V3 config, CSP, sandbox page, permissions
├── offscreen.html           # Offscreen document entry point
├── offscreen.js             # Contiguous IndexedDB Blob assembly, FFmpeg worker orchestration, sandbox bridge
├── popup.html               # Extension popup markup (Dashboard, Grabber, History, About, Settings)
├── popup.js                 # Popup UI state, settings persistence, YouTube scan trigger
├── style.css                # Layout and Light/Dark/Glass themes
├── yt_button.js             # Injected YouTube Watch/Shorts/Music download button & quality picker menu
├── yt_cipher.js             # YouTube format parsing, stream pairing, URL expiry checks
├── yt_page_probe.js         # MAIN-world YouTube player metadata probe
├── yt_sandbox.html          # MV3 sandboxed page permitted to evaluate challenge solver code
├── yt_sandbox.js            # Sandbox postMessage handler with preprocessed-player caching
├── LICENSE                  # MIT License
└── README.md
```

### How Releases Work
`.github/workflows/release.yml` validates `manifest.json` and runs `node --check` on every runtime JavaScript file before packaging runtime assets into a flat MV3 ZIP and generating `SHA256SUMS.txt`:
- Pushing to `main` runs validation and packaging checks.
- Pushing a `v*` tag (for example `v1.2.0`) publishes a GitHub Release (`--latest` for stable tags, `--prerelease` for tags containing `-`).
- Pushing to `exp/yt-grabber` updates the rolling `exp-yt-grabber` prerelease.

---

## Permissions

| Permission | Purpose |
| :--- | :--- |
| `downloads`, `downloads.open` | Trigger browser saves and open completed files |
| `storage`, `unlimitedStorage` | Persist settings, task state, history, and IndexedDB chunks |
| `offscreen` | Assemble large Blobs and run FFmpeg WASM outside the service worker |
| `activeTab`, `scripting` | Scan active pages and inject the YouTube `MAIN`-world probe |
| `webRequest` | Observe `POST /videoplayback` request bodies on YouTube to capture the active stream's `poToken` (non-blocking) |
| `contextMenus` | Add "Download with CzDM" to the browser context menu |
| `clipboardRead` | Enable clipboard URL detection in Add URL and Batch Import |
| `notifications` | Show desktop notifications for completion, retry, and failure events |
| `alarms` | Keep the service worker responsive during queued retries and active transfers |
| `<all_urls>` | Fetch media across origins and render in-page prompts/toasts |

### Content Security Policy
- Extension pages restrict scripts to `'self' 'wasm-unsafe-eval'` so `ffmpeg-core.wasm` can instantiate without enabling `eval` on regular extension pages.
- `yt_sandbox.html` is isolated under MV3 `sandbox.pages` solely to run `yt.solver` challenge evaluation without access to Chrome extension APIs.

---

## Third-Party Assets

Vendored runtime bundles in `vendor/` include:
- **`ffmpeg-core.js` / `ffmpeg-core.wasm`** — FFmpeg compiled to WebAssembly for local `-c copy` muxing.
- **`sabr.min.js`** — Bundled from [`googlevideo`](https://github.com/LuanRT/googlevideo) (MIT) and [`@bufbuild/protobuf`](https://github.com/bufbuild/protobuf-es) (Apache-2.0).
- **`yt.solver.lib.min.js` / `yt.solver.core.min.js`** — From [`yt-dlp/ejs`](https://github.com/yt-dlp/ejs) (Unlicense).

---

## License

MIT License — see [LICENSE](LICENSE) for full text.

Copyright (c) 2026 Cyberzilla.
