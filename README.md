# AIClient2API Speedtest Plugin

A diagnostic and network benchmarking plugin for [AIClient2API](https://github.com/justlovemaki/AIClient2API).

It measures the outbound route used by AIClient2API — via `PROXY_URL` (HTTP, HTTPS, or SOCKS5) or through the container's default network route.

![Plugin Type](https://img.shields.io/badge/plugin%20type-middleware-blue)
![AIClient2API](https://img.shields.io/badge/AIClient2API-3.x-green)
![Version](https://img.shields.io/badge/version-v1.5.1-brightgreen)

## Features

- Exit IP, country, city, ASN, ISP, TLS, HTTP, and Cloudflare colo inspection.
- Local/container DNS resolution timing (not DNS resolution through the proxy).
- Latency and jitter probes against Cloudflare and Google.
- Download and upload throughput measurements.
- Background health checks with configurable intervals and up to 50 persisted history records.
- Dashboard with live progress, incremental metrics, and history.
- Per-step and overall deadlines; active HTTP requests are aborted on timeout or plugin shutdown.
- Persistent settings and history stored outside the plugin package in `configs/`.
- Authenticated management API using AIClient2API's `createPluginApi` interface.

## Backend structure

The backend is split by responsibility while keeping the plugin entry point and HTTP routes stable:

| Module | Responsibility |
|---|---|
| `index.js` | Plugin lifecycle, route registration, status payloads, and auto-test scheduling |
| `lib/constants.js` | Endpoints, limits, and test profiles |
| `lib/proxy.js` | Proxy-agent creation and credential-safe URL display |
| `lib/storage.js` | Settings and history persistence |
| `lib/network.js` | HTTP request lifecycle, latency probes, GeoIP, and throughput measurements |
| `lib/job-manager.js` | Test orchestration, deadlines, cancellation, and history entries |

The browser dashboard remains in `speedtest.html`; its API contract is unchanged.

## Development

Requires Node.js 20 or newer.

```bash
npm install
npm test
```

The test suite covers proxy handling, credential redaction, storage round-trips, throughput calculations, and job lifecycle outcomes.

## Building the release ZIP

Every distributable release must include the complete `lib/` directory. The plugin imports its backend modules from there; an archive containing only `index.js`, `speedtest.html`, and `package.json` will fail to load.

Run these commands from the repository root, on the release branch or tag:

```bash
rm -f speedtest.zip
zip -r speedtest.zip index.js speedtest.html package.json README.md lib/
```

Check the archive before uploading it:

```bash
unzip -l speedtest.zip
```

The archive must have this layout, with `index.js` at the ZIP root (not inside an enclosing `speedtest/` directory):

```text
index.js
speedtest.html
package.json
README.md
lib/
  constants.js
  job-manager.js
  network.js
  proxy.js
  storage.js
```

You can run these checks to catch a wrongly nested or incomplete archive:

```bash
unzip -Z1 speedtest.zip | grep -Fx 'index.js'
unzip -Z1 speedtest.zip | grep -Fx 'lib/network.js'
unzip -Z1 speedtest.zip | grep -Fx 'lib/job-manager.js'
```

All three commands should print a matching path. Do not include the repository's `.git/`, `node_modules/`, `test/`, or `.github/` directories in the release archive.

When preparing a new release, keep the plugin version in `lib/constants.js` and `package.json` in sync, run `npm test`, build and inspect `speedtest.zip`, then attach that exact ZIP file to the GitHub Release. Use the same asset URL in the Plugin Market entry.

## Installation

### Method 1: Upload via AIClient2API Web UI

1. Download the pre-packaged `speedtest.zip` from [Releases](../../releases).
2. Open the AIClient2API Web Console (`http://<your-host>:3000`).
3. Navigate to **Plugin Management**.
4. Click **Upload Plugin** and select `speedtest.zip`.
5. Enter your admin password and confirm package trust to enable the plugin.
6. Open `/speedtest.html` to access the benchmark interface.

The ZIP archive must contain `index.js`, `speedtest.html`, `package.json`, and the complete `lib/` directory at its root.

### Method 2: Manual Filesystem Installation

1. Place the plugin directory inside `src/plugins-user/`.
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
4. If plugin verification is enabled, approve the plugin via the Web UI.

## API Endpoints

All endpoints require an authenticated admin session when called directly:

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/speedtest` | Summary status (settings, running state, last result). |
| `GET` | `/api/speedtest/status` | Full status including active job progress and network route config. |
| `GET` | `/api/speedtest/history` | Historical test runs (up to 50 records). |
| `POST` | `/api/speedtest/run` | Start a manual test run (`{ downloadSize: 25, uploadSize: 2 }`). |
| `POST` | `/api/speedtest/auto` | Configure automated monitoring (`{ auto: true, intervalMin: 15 }`). |
| `GET` | `/speedtest.html` | Interactive Web Dashboard. |

## License

MIT
