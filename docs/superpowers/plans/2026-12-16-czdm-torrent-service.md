# CzDM Torrent Background Service (`czdm.exe`) & WebSocket Bridge Implementation Plan

> **Goal:** Menambahkan dukungan download BitTorrent penuh (magnet link, file `.torrent`, DHT, TCP/uTP, UDP tracker, multi-file, file berukuran puluhan GB) ke CzDM melalui service latar belakang khusus berbahasa C++ (`czdm.exe`) yang berkomunikasi dengan ekstensi MV3 melalui WebSocket lokal terautentikasi.

**Tech Stack:**
- **Native Service (`czdm.exe`, folder `service/`):** C++20, CMake + `vcpkg`, `libtorrent-rasterbar` (BitTorrent v1/v2, DHT, uTP, fast-resume), `Boost.Beast` + `Boost.Asio` (WebSocket server `127.0.0.1`), `nlohmann/json`, Windows API (`Shell_NotifyIconW`, `BCryptGenRandom`, `CreateMutexW`, `ShellExecuteW`).
- **Extension MV3:** Vanilla JS (`background.js`, `popup.js`, `injector.js`), `popup.html`, `style.css`, `manifest.json`.

---

## 1. Prinsip Arsitektur & Alasan Desain

1. **Mengapa `czdm.exe` terpisah via WebSocket:** Ekstensi Chrome/Edge Manifest V3 tidak punya akses raw TCP/UDP socket maupun direct filesystem streaming multi-GB. Menjalankan `libtorrent` di `czdm.exe` membuat proses download tetap berjalan stabil di latar belakang meski browser ditutup atau MV3 Service Worker sedang tidur, lalu menulis file langsung ke folder Downloads tanpa melewati IndexedDB atau Blob RAM limit.
2. **Mengapa User-Session Tray Daemon (bukan Windows SCM `SYSTEM` Service):** Windows Service (`Session 0` / `LocalSystem`) kesulitan mengakses folder `%USERPROFILE%\Downloads` milik user yang login dan tidak bisa langsung memanggil `explorer.exe /select` di desktop user. `czdm.exe` berjalan sebagai background daemon di user session (ikon System Tray + optional auto-start di `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`).
3. **Mengapa `Boost.Beast` + `libtorrent`:** `libtorrent` sudah bergantung pada `Boost`, sehingga memakai `Boost.Beast` untuk WebSocket server tidak menambah dependensi runtime baru, hemat memori, dan memberi kontrol penuh atas header HTTP Upgrade (`Origin` check) sebelum koneksi WebSocket diterima.
4. **MV3 Service Worker Lifecycle Resilience:** Jika browser restart atau Service Worker (`background.js`) tidur saat tidak ada tab aktif, `czdm.exe` tetap melanjutkan unduhan torrent. Saat `background.js` bangun (lewat `popup.js`, klik `magnet:`, `chrome.alarms`, atau `chrome.contextMenus`), ekstensi reconnect ke `ws://127.0.0.1:<port>` dan langsung menerima `snapshot` penuh dari `czdm.exe`.

---

## 2. Keamanan WebSocket Lokal (`ws://127.0.0.1:<port>`)

Server WebSocket lokal di `127.0.0.1` berisiko diserang Cross-Site WebSocket Hijacking (CSWSH) oleh halaman web berbahaya yang terbuka di browser. Oleh karena itu, **semua** lapisan keamanan berikut wajib diterapkan:

1. **Loopback-Only Bind:** Socket hanya bind ke `127.0.0.1` (default port `47290`, dapat dikonfigurasi). Dilarang bind ke `0.0.0.0`.
2. **Validasi Header `Origin` saat HTTP Upgrade:**
   - Saat menerima HTTP Upgrade request di `Boost.Beast`, baca header `Origin`.
   - Tolak (`HTTP 403 Forbidden`) bila `Origin` kosong atau tidak diawali `chrome-extension://`.
   - Opsional di `service.json`: izinkan pin `allowedExtensionIds` (mis. ID ekstensi CzDM yang terpasang) untuk perlindungan ekstra.
3. **Autentikasi Token per-Instalasi:**
   - Saat pertama kali dijalankan, `czdm.exe` membuat 32-byte random token via `BCryptGenRandom` dan menyimpannya ke `%LOCALAPPDATA%\CzDM\service.json`.
   - Koneksi WebSocket baru wajib mengirim pesan `auth` dalam batas waktu 3 detik. Token dibandingkan dengan constant-time comparison; jika salah atau timeout, server langsung menutup koneksi (`4001 Unauthorized`).
   - User menyalin token dari menu tray/konsol `czdm.exe` ke Settings ekstensi CzDM sekali saja (tersimpan di `chrome.storage.local`).
4. **Path Traversal & Input Validation:**
   - Validasi format `magnet:?` (`urn:btih:` / `urn:btmh:`) dan batas ukuran upload `.torrent` (maksimal `10 MB`).
   - Sanitasi nama folder/file dan verifikasi `std::filesystem::weakly_canonical` agar output tidak bisa keluar dari root folder download yang dikonfigurasi.

---

## 3. Struktur Direktori Target

### A. Native C++ Service (`service/` di root repo atau subproject terpisah)
- `service/CMakeLists.txt` — Build target `czdm.exe` (Windows x64, `WIN32` subsystem untuk tray mode + `--console` flag untuk debug).
- `service/vcpkg.json` — Dependensi: `libtorrent`, `boost-beast`, `boost-asio`, `nlohmann-json`.
- `service/src/main.cpp` — Entry point, CLI flags (`--daemon`, `--console`, `--install-startup`, `--uninstall-startup`), single-instance mutex (`Global\CzDM_TorrentService_Mutex`).
- `service/src/config.hpp/.cpp` — Load/save `%LOCALAPPDATA%\CzDM\service.json` (port, token, saveDir, speed limits, seeding policy, allowedExtensionIds) + token generator (`BCryptGenRandom`).
- `service/src/ws_server.hpp/.cpp` — `Boost.Beast` async WebSocket server (`127.0.0.1`, `Origin` guard, auth state machine, broadcast throttle, request/response dispatch).
- `service/src/torrent_manager.hpp/.cpp` — Wrapper `libtorrent::session`: load/save `fastresume` & `.torrent` metadata cache, add magnet / base64 `.torrent`, pause/resume/remove, `file_priority`, bandwidth limits, `alert` polling & DTO builder.
- `service/src/tray_win.hpp/.cpp` — Windows System Tray icon (`Shell_NotifyIconW`) dengan menu: Status, Copy Auth Token, Open Downloads Folder, Auto-Start on Login toggle, Exit.

### B. Modifikasi Ekstensi MV3 (Root Project)
- `torrent_bridge.js` *(baru, di-`importScripts` oleh `background.js`)* — Client `WebSocket` ke `ws://127.0.0.1:<port>`, state auth, reconnect exponential backoff, request-response correlation (`reqId` + timeout), heartbeat `ping`, dan penyimpanan cache `torrentTasks`.
- `magnet_intercept.js` *(baru, content script ringan atau integrasi di `manifest.json`)* — Menangkap klik `<a href^="magnet:">` di halaman web ketika fitur torrent + auto-intercept aktif.
- `background.js` — Integrasi `torrent_bridge.js`, penggabungan `torrentTasks` ke `getBroadcastTasks()`, routing aksi (`add_magnet`, `add_torrent_file`, `pause_task`, `resume_task`, `cancel_task`, `open_file`, `open_folder`, `set_torrent_file_priorities`), intersepsi file `.torrent` di `chrome.downloads.onCreated`, serta dukungan link `magnet:` di `chrome.contextMenus.onClicked`.
- `popup.html`, `popup.js`, `style.css` — Tab Settings bagian **Torrent Service (`czdm.exe`)**, modal Add URL (mendukung `magnet:` dan tab/picker file `.torrent`), baris task torrent di Dashboard (badge, seeds/peers, upload speed), dan daftar file + prioritas di `#infoModal`.
- `manifest.json` — Registrasi `magnet_intercept.js` di `content_scripts` (opsional jika ditangani terpisah dari `injector.js`) dan memastikan CSP `extension_pages` tidak memblokir koneksi `ws://127.0.0.1:*`.

---

## 4. Kontrak Protokol WebSocket (`v1`)

Seluruh frame WebSocket menggunakan JSON UTF-8.

### A. Request dari Ekstensi ke `czdm.exe`
| `type` | Payload Utama | Fungsi |
| :--- | :--- | :--- |
| `auth` | `{ reqId, token, protocolVersion: 1 }` | Autentikasi sesi koneksi WebSocket |
| `ping` | `{ ts }` | Keepalive heartbeat (tiap 20 detik saat task aktif) |
| `get_snapshot` | `{ reqId }` | Mengambil seluruh daftar torrent & config aktif |
| `add_magnet` | `{ reqId, magnetUri, paused?, saveSubdir? }` | Menambahkan download dari magnet link |
| `add_torrent_file` | `{ reqId, filename, torrentBase64, paused? }` | Menambahkan download dari file `.torrent` |
| `pause_torrent` | `{ reqId, id }` | Menjeda torrent (`lt::torrent_handle::pause`) |
| `resume_torrent` | `{ reqId, id }` | Melanjutkan torrent (`lt::torrent_handle::resume`) |
| `remove_torrent` | `{ reqId, id, deleteFiles }` | Menghapus torrent (+ file parsial/selesai jika `deleteFiles: true`) |
| `set_file_priorities` | `{ reqId, id, priorities: number[] }` | Memilih file mana yang didownload (`0`=skip, `1`=normal, `7`=high) |
| `update_config` | `{ reqId, maxDownloadKBps, maxUploadKBps, maxConcurrent, seedRatioLimit, stopSeedingOnComplete }` | Sinkronisasi limit bandwidth & kebijakan seeding |
| `open_path` | `{ reqId, id, revealInFolder, fileIndex? }` | Membuka file atau menyorot folder di Windows Explorer |

### B. Event & Response dari `czdm.exe` ke Ekstensi
- `auth_ok`: `{ type: "auth_ok", daemonVersion, port, saveDir }`
- `auth_error`: `{ type: "auth_error", error }`
- `res`: `{ type: "res", reqId, ok, data?, error? }`
- `snapshot`: `{ type: "snapshot", tasks: TorrentTaskDto[] }`
- `task_update`: `{ type: "task_update", task: TorrentTaskDto }` *(push tiap ~1000ms saat aktif, dan instan saat status berubah)*
- `task_removed`: `{ type: "task_removed", id }`
- `pong`: `{ type: "pong", ts }`

### C. Skema `TorrentTaskDto` (Selaras dengan Dashboard `popup.js`)
```json
{
  "id": "bt_0123456789abcdef0123456789abcdef01234567",
  "type": "torrent",
  "infoHash": "0123456789abcdef0123456789abcdef01234567",
  "url": "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
  "filename": "ubuntu-24.04-desktop-amd64.iso",
  "status": "queued | metadata | running | paused | seeding | completed | error",
  "loaded": 1073741824,
  "total": 6112444416,
  "speed": 15728640,
  "uploadSpeed": 262144,
  "peers": 34,
  "seeds": 18,
  "remainingTime": 320,
  "progress": 0.1756,
  "priority": 12,
  "savePath": "C:\\Users\\Cyberzilla\\Downloads\\CzDM\\ubuntu-24.04-desktop-amd64.iso",
  "files": [
    { "index": 0, "path": "ubuntu-24.04-desktop-amd64.iso", "size": 6112444416, "loaded": 1073741824, "priority": 4 }
  ],
  "errorMessage": ""
}
```

---

## 5. Rencana Implementasi Bertahap (Task-by-Task)

### Fase 1: Setup Project C++ & Konfigurasi Service
- [ ] **1.1** Buat `service/CMakeLists.txt` dan `service/vcpkg.json` (`libtorrent`, `boost-beast`, `boost-asio`, `nlohmann-json`), verifikasi kompilasi awal `czdm.exe` di Windows (MSVC x64).
- [ ] **1.2** Implementasikan `service/src/config.hpp/.cpp`: lokasi config `%LOCALAPPDATA%\CzDM\service.json`, generator token via `BCryptGenRandom`, default folder `%USERPROFILE%\Downloads\CzDM`, dan utilitas validasi/sanitasi path.
- [ ] **1.3** Implementasikan single-instance mutex dan parser CLI (`--console`, `--daemon`, `--show-token`) di `service/src/main.cpp`.

### Fase 2: Server WebSocket Lokal Terautentikasi (`ws_server`)
- [ ] **2.1** Implementasikan listener `boost::asio::ip::tcp::acceptor` khusus `127.0.0.1:<port>`.
- [ ] **2.2** Tambahkan interceptor HTTP Upgrade (`beast::websocket::stream::accept_ex` / manual `http::read` sebelum `accept`) untuk memeriksa header `Origin: chrome-extension://...` dan menolak `http://`/`https://` dengan `403`.
- [ ] **2.3** Implementasikan handshake `auth` (timeout 3 detik, constant-time token comparison), router request JSON ber-`reqId`, dan broadcast non-blocking ke semua client terautentikasi.
- [ ] **2.4** Uji dengan skrip Node: verifikasi koneksi web origin (`https://evil.com`) ditolak `403`, token salah ditolak `4001`, dan token valid menerima `auth_ok` + `snapshot`.

### Fase 3: Engine BitTorrent (`libtorrent`) & System Tray Windows
- [ ] **3.1** Implementasikan `TorrentManager` di `service/src/torrent_manager.cpp`: inisialisasi `lt::session` (DHT, PEX, LSD, uTP, port forwarding UPnP/NAT-PMP opsional), restore `fastresume` + `.torrent` dari `%LOCALAPPDATA%\CzDM\state\` saat startup.
- [ ] **3.2** Implementasikan `add_magnet`, `add_torrent_file` (decode base64, verifikasi infohash/duplicate, simpan `.torrent` lokal), `pause_torrent`, `resume_torrent`, `remove_torrent`, dan `set_file_priorities`.
- [ ] **3.3** Implementasikan alert loop & throttled state emitter: konversi `lt::torrent_status` menjadi `TorrentTaskDto`, tangani `save_resume_data_alert` secara periodik dan saat shutdown bersih agar progress tidak hilang.
- [ ] **3.4** Implementasikan `open_path` (`ShellExecuteW` untuk buka file / `explorer.exe /select,"..."` untuk buka folder dengan path tervalidasi) dan `update_config` (limit upload/download & stop-seeding on finish).
- [ ] **3.5** Implementasikan `tray_win.cpp` (`Shell_NotifyIconW`) untuk status koneksi, salin auth token ke clipboard, buka folder Downloads, toggle auto-start Windows, dan shutdown bersih (`save_resume_data` sebelum exit).

### Fase 4: Extension WebSocket Bridge (`torrent_bridge.js` & `background.js`)
- [ ] **4.1** Buat `torrent_bridge.js` untuk `background.js`: koneksi WebSocket ke `ws://127.0.0.1:<port>`, auto-auth, antrean pending requests ber-`reqId`, reconnect backoff (`1s -> 2s -> 5s -> 15s`), serta `ping` tiap 20 detik selama ada task torrent aktif.
- [ ] **4.2** Tambahkan pengaturan baru di `appSettings` (`background.js` lines 85-98):
  - `torrentEnabled` (`false` default hingga user aktifkan)
  - `torrentWsPort` (`47290`)
  - `torrentAuthToken` (`""`)
  - `torrentAutoIntercept` (`true`)
  - `torrentStopSeedingOnComplete` (`false`)
- [ ] **4.3** Integrasikan ke `background.js`:
  - `getBroadcastTasks()` menggabungkan `tasks` (HTTP/YT) + `torrentTasks` dari `torrent_bridge.js`.
  - Pastikan `runGarbageCollector()` tidak pernah menyentuh ID berawalan `bt_`.
  - Routing `pause_task`, `resume_task`, `cancel_task`, `open_file`, `open_folder`, dan `clear_tasks` ke `torrent_bridge.js` ketika `id` milik `torrentTasks`.
  - Tangani `chrome.contextMenus.onClicked` (lines 759-765) agar link `magnet:?` dan `.torrent` bisa langsung dikirim ke `czdm.exe`.
  - Tangani `.torrent` di `chrome.downloads.onCreated` (lines 657-715): jika URL/ekstensi adalah `.torrent` dan `torrentEnabled && torrentAutoIntercept`, batalkan download Chrome, fetch bytes `.torrent` (max 10 MB), dan kirim `add_torrent_file` ke `czdm.exe`.
  - Trigger `addToHistory()` dan `notifyUser()` saat task torrent berpindah ke `completed` atau `seeding` pertama kali.

### Fase 5: Intersepsi `magnet:` & Pembaruan UI Popup (`popup.html`, `popup.js`, `style.css`)
- [ ] **5.1** Buat `magnet_intercept.js` (didaftarkan di `manifest.json` `content_scripts`): dengarkan klik link `a[href^="magnet:"]` dalam capture phase saat `torrentEnabled && torrentAutoIntercept` aktif, cegah dialog OS default browser jika disetujui, tampilkan prompt konfirmasi `show_page_prompt` (jika `showPrompt` aktif) atau langsung antrekan ke `background.js`.
- [ ] **5.2** Perbarui tab **Settings** di `popup.html` & `popup.js`:
  - Seksi **Torrent Service (`czdm.exe`)**: toggle aktif, input Port, input Auth Token (masked + tombol show/hide), badge status koneksi real-time (`Connected` / `Disconnected` / `Auth Failed`), tombol **Test Connection**, toggle auto-intercept `magnet:`/`.torrent`, dan opsi seeding.
- [ ] **5.3** Perbarui modal **Add New Download** di `popup.html` & `popup.js`:
  - Izinkan skema `magnet:?xt=...` pada input Single URL & Batch Import (`isValidInputUrl`), tampilkan info jenis link `Magnet Torrent`.
  - Tambahkan mode/tombol ketiga **`.torrent File`** (`<input type="file" accept=".torrent">`) yang membaca file via `FileReader` -> base64 lalu mengirim `add_torrent_file`.
- [ ] **5.4** Perbarui rendering baris task & Info Modal di `popup.js` & `style.css`:
  - Tampilkan badge `[TORRENT]` dan metadata ringkas (`seeds`, `peers`, kecepatan `↑ upload`) di `.file-meta`.
  - Pastikan tombol `Open File` / `Open Folder` di baris/konteks task torrent memanggil action baru ke `background.js` -> `open_path` di `czdm.exe`.
  - Di `#infoModal`, bila `task.type === 'torrent'`, tampilkan daftar file di dalam torrent beserta progress per file dan checkbox prioritas (skip/download) yang memanggil `set_file_priorities`.

### Fase 6: Pengujian & Verifikasi End-to-End
- [ ] **6.1 Test Keamanan Service C++:** Coba konek ke `ws://127.0.0.1:47290` dengan `Origin: https://evil.com` (harus ditolak `403`), tanpa token / token salah (harus ditolak `4001`), dan `saveSubdir: "../../Windows/System32"` (harus ditolak/disanitasi).
- [ ] **6.2 Test Resiliensi MV3:** Tambah magnet legal (mis. Ubuntu ISO / Debian ISO), matikan Service Worker di `chrome://serviceworker-internals` sementara `czdm.exe` tetap jalan, buka ulang popup CzDM, pastikan `snapshot` langsung sinkron menampilkan progress terbaru tanpa kehilangan state.
- [ ] **6.3 Test Multi-file & Fast-Resume:** Tambah torrent multi-file, nonaktifkan sebagian file lewat `#infoModal`, pause, tutup & jalankan ulang `czdm.exe`, resume, verifikasi file yang di-skip tidak ikut terunduh dan progress dilanjutkan dari titik terakhir.
- [ ] **6.4 Regression Check:** Jalankan `node --check` di seluruh file JS ekstensi dan pastikan download HTTP biasa serta YouTube Grabber (`yt_button.js` & `yt_muxed`) tetap bekerja tanpa regresi.
