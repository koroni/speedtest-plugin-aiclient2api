# AIClient2API Speedtest Plugin

A diagnostic and network benchmarking plugin for [AIClient2API](https://github.com/justlovemaki/AIClient2API).

It measures the exact outbound route used by AIClient2API — whether via `PROXY_URL` (HTTP, HTTPS, or SOCKS5) or through the container's default network route.

![Plugin Type](https://img.shields.io/badge/plugin%20type-middleware-blue)
![AIClient2API](https://img.shields.io/badge/AIClient2API-3.x-green)
![Version](https://img.shields.io/badge/version-v1.5.1-brightgreen)

---

## Features

- **Comprehensive Route Inspection:**
  - Outbound Exit IP, Country, City, ASN, and ISP via `ipwho.is` and Cloudflare Trace.
  - HTTP protocol and TLS version negotiation details.
  - Cloudflare data center edge code (`colo`).
- **DNS Performance:**
  - Local/container DNS resolution timing (not DNS resolution through the proxy).
- **Latency & Jitter Analysis:**
  - Multi-probe testing against Cloudflare (`cp.cloudflare.com`) and Google (`gstatic.com`).
  - Min / Avg / Max latency calculation.
  - Jitter calculation across consecutive probe sequences.
  - Fail-fast protection: automatically aborts if the connection route is unreachable.
- **Throughput Benchmarking:**
  - Download speed testing (1 MB, 5 MB, 25 MB, 100 MB).
  - Upload speed testing (2 MB, 10 MB).
- **Background Health Monitoring:**
  - Configurable continuous testing schedule (5, 15, 30, or 60 minutes).
  - Lightweight test routine (Trace + Latency + 1 MB download) to avoid saturating proxies.
  - In-memory and persistent circular test history (up to 50 runs, survives restarts).
- **Interactive UI Dashboard:**
  - Real-time live updating: metrics, ISP, GeoIP, and latency populate incrementally as tests progress.
  - Streaming download throughput indicator during active downloads.
  - Inline progress bar and step tracking built directly into the control panel.
  - Separate dedicated results card with stable layout geometry (no jumping or content shifts).
  - Responsive control panel served natively inside AIClient2API at `/speedtest.html`.
  - Dark-mode interface matching the AIClient2API theme.
- **Reliability & Security:**
  - Asynchronous background worker model: avoids triggering PluginManager's 10-second synchronous operation timeout.
  - Per-step and overall deadlines; active HTTP requests are aborted on timeout or plugin shutdown.
  - Isolated state storage: persistent settings and history are written into `configs/`, ensuring the plugin's package directory remains unmodified (preventing HMAC SHA-256 package hash mismatches).
  - Compatible with AIClient2API's `createPluginApi` authenticated management interface.

---

## Installation

### Method 1: Upload via AIClient2API Web UI (Recommended)

1. Download the pre-packaged `speedtest.zip` from [Releases](../../releases) (or package the folder yourself):
   ```bash
   zip -r speedtest.zip speedtest/ -x "*.git*"
   ```
   *Make sure `index.js` and `speedtest.html` are at the root of the archive or inside the `speedtest/` folder.*
2. Open the AIClient2API Web Console (`http://<your-host>:3000`).
3. Navigate to **Plugin Management**.
4. Click **Upload Plugin** and select `speedtest.zip`.
5. Enter your admin password and confirm package trust to enable the plugin.
6. Open `/speedtest.html` to access the benchmark interface.

### Method 2: Manual Filesystem Installation

1. Place the `speedtest` directory inside `src/plugins-user/`:
   ```bash
   # If running with Docker Compose:
   cp -r speedtest /path/to/aiclient2api/plugins/speedtest
   ```
2. Enable the plugin in `configs/plugins.json`:
   ```json
   {
     "plugins": {
       "speedtest": {
         "enabled": true
       }
     }
   }
   ```
3. Restart AIClient2API.
4. If using AIClient2API with plugin verification enabled, approve the plugin via the Web UI.

---

## API Endpoints

All endpoints require an authenticated admin session when called directly:

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/speedtest` | Summary status (current settings, running state, last result). |
| `GET` | `/api/speedtest/status` | Full status including active job progress and network route config. |
| `GET` | `/api/speedtest/history` | Historical test runs (up to 50 records). |
| `POST` | `/api/speedtest/run` | Start a manual test run (`{ downloadSize: 25, uploadSize: 2 }`). |
| `POST` | `/api/speedtest/auto` | Configure automated monitoring (`{ auto: true, intervalMin: 15 }`). |
| `GET` | `/speedtest.html` | Interactive Web Dashboard. |

---

## License

MIT
