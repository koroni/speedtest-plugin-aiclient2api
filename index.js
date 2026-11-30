// Plugin speedtest for AIClient2API gateway (/app/src/plugins-user/speedtest).
// Measures outbound connection route used by AIClient2API:
//   - If PROXY_URL is configured in config.json, traffic routes through that proxy
//     using the matching agent (SOCKS / HTTP / HTTPS);
//   - Otherwise, measures through the container/system default route.
// Capabilities:
//   - Trace & GeoIP: Exit IP, Country, City, ASN/ISP, Cloudflare colo, TLS/HTTP version;
//   - DNS: Resolution latency;
//   - Latency & Jitter: Multi-probe ping to Cloudflare & Google gstatic endpoints;
//   - Bandwidth: Download and upload speed tests;
//   - Continuous monitoring: Automated background light checks (5/15/30/60 min);
//   - Reliability: Per-step timeouts, total caps, fail-fast on dead connections;
//   - Persistence: Settings & history in configs/ directory (isolated from plugin code);
//   - Clean UI: Live progress bar, step statuses, responsive status dashboard.
// Settings & history in /app/configs/ (persistent directory; writing inside plugin folder
// would invalidate package SHA-256 hash and trigger PLUGIN_PACKAGE_CHANGED).
// Asynchronous background job model avoids plugin-manager's 10s synchronous operation timeout.
// Safe error handling ensures operations never crash unhandled.
// Format — ESM (aligns with AIClient2API package.json "type": "module").
import https from 'node:https';
import http from 'node:http';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';

const PLUGIN_NAME = 'speedtest';
const CONFIGS_DIR = path.join(process.cwd(), 'configs');
const SETTINGS_FILE = path.join(CONFIGS_DIR, 'speedtest-settings.json');
const HISTORY_FILE = path.join(CONFIGS_DIR, 'speedtest-history.json');
const HISTORY_MAX = 50;
const INTERVALS = [5, 15, 30, 60]; // minutes, allowed intervals for auto test
const PROBE_URLS = {
  cloudflare: 'https://cp.cloudflare.com/generate_204',
  gstatic: 'https://www.gstatic.com/generate_204',
};
const TRACE_URL = 'https://www.cloudflare.com/cdn-cgi/trace';
const IPINFO_URL = 'https://ipwho.is/'; // + <ip>, no api key required
const DOWNLOAD_URL = 'https://speed.cloudflare.com/__down?bytes=';
const UPLOAD_URL = 'https://speed.cloudflare.com/__up';
// Download sizes: selectable based on mode to provide fast feedback even over slower links
const DOWNLOAD_SIZES_DIRECT = { 5: 5 * 1024 * 1024, 25: 25 * 1024 * 1024, 100: 100 * 1024 * 1024 };
const DOWNLOAD_SIZES_PROXY = { 1: 1024 * 1024, 5: 5 * 1024 * 1024, 25: 25 * 1024 * 1024 };
const UPLOAD_SIZES = { 2: 2 * 1024 * 1024, 10: 10 * 1024 * 1024 };
const LIGHT_DOWNLOAD_BYTES = 1024 * 1024;
// Request timeouts: idle (no incoming data) + total (hard cap on whole request)
const PROBE_IDLE_MS = 8000;
const PROBE_TOTAL_MS = 10000;
const TRACE_TOTAL_MS = 15000;
const DOWNLOAD_IDLE_MS = 30000;
const DOWNLOAD_TOTAL_PROXY_MS = 180000;
const DOWNLOAD_TOTAL_DIRECT_MS = 150000;
const UPLOAD_IDLE_MS = 30000;
const UPLOAD_TOTAL_MS = 90000;
// Hard caps per step: step timeout aborts test with partial results
const STEP_CAPS = { info: 75000, dns: 12000, latency: 160000, download: 210000, upload: 100000 };
const JOB_DEADLINE_MS = 560000; // Overall job cap

const STEPS_FULL = ['info', 'dns', 'latency', 'download', 'upload'];
const STEPS_LIGHT = ['info', 'latency', 'download'];

let settings = { auto: false, intervalMin: 15 };
let history = []; // newest first, capped at HISTORY_MAX
let job = null; // active or last finished test
let autoTimer = null;
let nextRunAt = null;
let pathAgent = false; // false = direct; Agent instance = configured PROXY_URL
let pathCfg = { mode: 'direct', url: null, providers: [] };

// ---------- Persistence (atomic write, isolated in configs/) ----------
function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJsonAtomic(file, obj) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o644 });
  fs.renameSync(tmp, file);
}

function loadState() {
  const s = loadJson(SETTINGS_FILE, {});
  if (typeof s.auto === 'boolean') settings.auto = s.auto;
  if (INTERVALS.includes(s.intervalMin)) settings.intervalMin = s.intervalMin;
  const h = loadJson(HISTORY_FILE, []);
  if (Array.isArray(h)) history = h.slice(0, HISTORY_MAX);
}

function saveSettings() {
  try {
    fs.mkdirSync(CONFIGS_DIR, { recursive: true });
    saveJsonAtomic(SETTINGS_FILE, { ...settings, updatedAt: new Date().toISOString() });
  } catch (e) {
    console.log(`[speedtest] settings save failed: ${e.message}`);
  }
}

function saveHistory() {
  try {
    fs.mkdirSync(CONFIGS_DIR, { recursive: true });
    saveJsonAtomic(HISTORY_FILE, history);
  } catch (e) {
    console.log(`[speedtest] history save failed: ${e.message}`);
  }
}

// ---------- Network Primitives (always resolve, never unhandled reject) ----------
// agent: false = direct; Agent = configured PROXY_URL.
// Timeouts: idleTimeoutMs (no data received) + totalMs (hard deadline on entire request).
function timedRequest(url, { method = 'GET', body = null, headers = {}, idleTimeoutMs = 10000, totalMs = null, keepBody = false, onProgress = null } = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let settled = false;
    let tcpMs = null;
    let tlsMs = null;
    let totalTimer = null;
    const finish = (r) => {
      if (!settled) {
        settled = true;
        if (totalTimer) clearTimeout(totalTimer);
        resolve(r);
      }
    };
    let req;
    try {
      req = https.request(new URL(url), { method, headers, agent: pathAgent, timeout: idleTimeoutMs }, (res) => {
        const ttfbMs = performance.now() - t0;
        let bytes = 0;
        const chunks = [];
        res.on('data', (c) => {
          bytes += c.length;
          if (keepBody && chunks.length < 4096) chunks.push(c);
          if (onProgress) onProgress(bytes);
        });
        res.on('end', () =>
          finish({
            ok: true,
            status: res.statusCode,
            tcpMs: tcpMs === null ? null : Math.round(tcpMs),
            tlsMs: tlsMs === null ? null : Math.round(tlsMs),
            ttfbMs: Math.round(ttfbMs),
            totalMs: Math.round(performance.now() - t0),
            bytes,
            body: keepBody ? Buffer.concat(chunks) : null,
          }),
        );
        res.on('error', (e) => finish({ ok: false, status: res.statusCode, bytes, error: e.message, totalMs: Math.round(performance.now() - t0) }));
      });
    } catch (e) {
      finish({ ok: false, error: e.message, totalMs: 0, bytes: 0 });
      return;
    }
    req.on('socket', (s) => {
      s.on('connect', () => {
        tcpMs = performance.now() - t0;
      });
      s.on('secureConnect', () => {
        tlsMs = performance.now() - t0;
      });
    });
    req.on('timeout', () => req.destroy(new Error('idle timeout')));
    req.on('error', (e) =>
      finish({
        ok: false,
        error: e.message,
        tcpMs: tcpMs === null ? null : Math.round(tcpMs),
        tlsMs: tlsMs === null ? null : Math.round(tlsMs),
        totalMs: Math.round(performance.now() - t0),
        bytes: 0,
      }),
    );
    // Hard cap on the whole request — safeguards against hanging connections
    if (totalMs) totalTimer = setTimeout(() => req.destroy(new Error('request timeout')), totalMs);
    if (body) req.write(body);
    req.end();
  });
}

function mbps(bytes, totalMs) {
  if (!totalMs) return null;
  return +((bytes * 8) / (totalMs / 1000) / 1e6).toFixed(2);
}

// Latency probes against target endpoint -> aggregate stats + details.
// Fail-fast logic: 2 consecutive failures abort remaining probes.
async function probeSet(url, count, label) {
  const probes = [];
  let failures = 0;
  let skipped = 0;
  let consecutiveFail = 0;
  for (let i = 0; i < count; i++) {
    if (job && job.progress) job.progress.detail = `${label}: probe ${i + 1}/${count}`;
    const r = await timedRequest(url, {
      idleTimeoutMs: PROBE_IDLE_MS,
      totalMs: PROBE_TOTAL_MS,
      headers: { 'Cache-Control': 'no-cache' },
    });
    if (r.ok && r.status === 204) {
      probes.push({ tcpMs: r.tcpMs, tlsMs: r.tlsMs, ttfbMs: r.ttfbMs });
      consecutiveFail = 0;
    } else {
      failures++;
      consecutiveFail++;
      if (consecutiveFail >= 2 && i < count - 1) {
        skipped = count - 1 - i;
        break;
      }
    }
  }
  const tt = probes.map((p) => p.ttfbMs).sort((a, b) => a - b);
  let jitterMs = null;
  if (probes.length >= 2) {
    let sum = 0;
    for (let i = 1; i < probes.length; i++) sum += Math.abs(probes[i].ttfbMs - probes[i - 1].ttfbMs);
    jitterMs = Math.round(sum / (probes.length - 1));
  }
  return {
    url,
    label,
    count,
    ok: probes.length,
    failures,
    skipped,
    dead: probes.length === 0,
    minMs: tt.length ? tt[0] : null,
    avgMs: tt.length ? Math.round(tt.reduce((a, b) => a + b, 0) / tt.length) : null,
    maxMs: tt.length ? tt[tt.length - 1] : null,
    jitterMs,
    probes,
  };
}

// trace + ipwho.is -> info; warnings captured gracefully
async function collectInfo(result) {
  const info = { ip: null, loc: null, colo: null, tls: null, http: null, ttfbMs: null, traceFailed: false };
  if (job && job.progress) job.progress.detail = 'trace…';
  const trace = await timedRequest(TRACE_URL, { idleTimeoutMs: 10000, totalMs: TRACE_TOTAL_MS, keepBody: true });
  if (!trace.ok || trace.status !== 200) {
    info.traceFailed = true;
    result.warning.push(`trace failed: ${trace.error || `HTTP ${trace.status}`}`);
    return info;
  }
  const kv = {};
  for (const line of trace.body.toString().split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  info.ip = kv.ip || null;
  info.loc = kv.loc || null;
  info.colo = kv.colo || null;
  info.tls = kv.tls || null;
  info.http = kv.http || null;
  info.ttfbMs = trace.ttfbMs;
  // ISP / ASN lookup via ipwho.is (optional metadata, failures do not break the test)
  if (info.ip) {
    if (job && job.progress) job.progress.detail = `whois ${info.ip}…`;
    const who = await timedRequest(IPINFO_URL + info.ip, { idleTimeoutMs: 10000, totalMs: TRACE_TOTAL_MS, keepBody: true });
    try {
      const j = JSON.parse(who.body.toString());
      if (j && j.success !== false) {
        info.country = j.country || null;
        info.city = j.city || null;
        info.isp = (j.connection && (j.connection.isp || j.connection.org)) || null;
        info.asn = (j.connection && j.connection.asn) || null;
      }
    } catch {
      result.warning.push('ipwho.is unavailable (ISP/ASN unknown)');
    }
  }
  return info;
}

async function measureDownload(bytes, result) {
  if (job && job.progress) job.progress.detail = `downloading ${bytes} bytes…`;
  const tStart = performance.now();
  const r = await timedRequest(DOWNLOAD_URL + bytes, {
    idleTimeoutMs: DOWNLOAD_IDLE_MS,
    totalMs: pathCfg.mode === 'proxy' ? DOWNLOAD_TOTAL_PROXY_MS : DOWNLOAD_TOTAL_DIRECT_MS,
    onProgress: (receivedBytes) => {
      const ms = Math.max(1, performance.now() - tStart);
      result.download = {
        requestedBytes: bytes,
        bytes: receivedBytes,
        totalMs: Math.round(ms),
        mbps: mbps(receivedBytes, ms),
        inProgress: true,
      };
    },
  });
  if (!r.ok) {
    result.warning.push(`download failed: ${r.error || `HTTP ${r.status}`}`);
    return null;
  }
  return { requestedBytes: bytes, bytes: r.bytes, ttfbMs: r.ttfbMs, totalMs: r.totalMs, mbps: mbps(r.bytes, r.totalMs) };
}

async function measureUpload(bytes, result) {
  if (job && job.progress) job.progress.detail = `uploading ${bytes} bytes…`;
  const payload = Buffer.alloc(bytes);
  payload.fill(0x61); // Uncompressible payload for accurate measurement
  const tStart = performance.now();
  result.upload = { bytes: 0, totalMs: 0, mbps: null, inProgress: true };
  const r = await timedRequest(UPLOAD_URL, {
    method: 'POST',
    body: payload,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes) },
    idleTimeoutMs: UPLOAD_IDLE_MS,
    totalMs: UPLOAD_TOTAL_MS,
  });
  if (!r.ok) {
    result.warning.push(`upload failed: ${r.error || `HTTP ${r.status}`}`);
    return null;
  }
  return { bytes, totalMs: r.totalMs, mbps: mbps(bytes, r.totalMs) };
}

// ---------- Background Job Engine ----------
function toHistoryEntry(r) {
  const lat = r.latency && r.latency.cloudflare;
  return {
    at: r.finishedAt,
    kind: r.kind,
    ok: !!r.ok,
    ip: (r.info && r.info.ip) || null,
    loc: (r.info && r.info.loc) || null,
    colo: (r.info && r.info.colo) || null,
    latencyAvgMs: lat ? lat.avgMs : null,
    jitterMs: lat ? lat.jitterMs : null,
    downMbps: (r.download && r.download.mbps) || null,
    error: r.error || null,
  };
}

function downloadSizes() {
  return pathCfg.mode === 'proxy' ? DOWNLOAD_SIZES_PROXY : DOWNLOAD_SIZES_DIRECT;
}

function startJob(kind, opts = {}) {
  if (job && job.status === 'running') return false;
  const steps = kind === 'full' ? STEPS_FULL : STEPS_LIGHT;
  job = {
    kind,
    status: 'running',
    step: null,
    steps,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    result: null,
    progress: null,
  };
  const result = { kind, startedAt: job.startedAt, warning: [], steps: [] };
  job.result = result;

  // Step runner with per-step hard cap (STEP_CAPS)
  const stepRunner = async (name, fn) => {
    result.steps.push(name);
    const capMs = STEP_CAPS[name] || 60000;
    job.step = name;
    job.progress = {
      stepIndex: result.steps.length,
      totalSteps: steps.length,
      step: name,
      startedAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + capMs).toISOString(),
      detail: '',
    };
    let timer = null;
    const cap = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`step '${name}' timed out (${Math.round(capMs / 1000)}s)`)), capMs);
    });
    try {
      return await Promise.race([fn(), cap]);
    } finally {
      clearTimeout(timer);
    }
  };

  (async () => {
    try {
      const via = pathCfg.mode === 'proxy' ? `via ${pathCfg.url}` : 'direct (default route)';

      // info: trace + GeoIP
      result.info = await stepRunner('info', async () => collectInfo(result));

      // dns (full test only)
      if (kind === 'full') {
        await stepRunner('dns', async () => {
          const t0 = performance.now();
          try {
            await dns.promises.lookup('speed.cloudflare.com');
            result.dnsMs = Math.round(performance.now() - t0);
          } catch (e) {
            result.warning.push(`dns failed: ${e.message}`);
          }
          return null;
        });
      }

      // latency; fail-fast aborts if connection is completely unreachable
      result.latency = await stepRunner('latency', async () => {
        const n = kind === 'full' ? 6 : 4;
        const cf = await probeSet(PROBE_URLS.cloudflare, n, 'cloudflare');
        if (cf.dead) {
          throw new Error(`connection is DOWN: all ${n} cloudflare latency probes failed (${via})`);
        }
        const out = { cloudflare: cf };
        if (kind === 'full') out.gstatic = await probeSet(PROBE_URLS.gstatic, n, 'gstatic');
        return out;
      });

      // download
      result.download = await stepRunner('download', async () => {
        const sizes = downloadSizes();
        const bytes = kind === 'full' ? sizes[opts.downloadSize] || sizes[5] || 5 * 1024 * 1024 : LIGHT_DOWNLOAD_BYTES;
        return await measureDownload(bytes, result);
      });

      // upload (full test only)
      if (kind === 'full') {
        result.upload = await stepRunner('upload', async () => {
          const upBytes = UPLOAD_SIZES[opts.uploadSize] || UPLOAD_SIZES[2];
          return await measureUpload(upBytes, result);
        });
      }

      result.ok = true;
      result.finishedAt = new Date().toISOString();
      job.status = 'done';
    } catch (e) {
      // Step timeout or network failure -> record partial test results
      result.ok = false;
      result.error = e.message;
      result.finishedAt = new Date().toISOString();
      job.status = 'error';
      job.error = e.message;
    }
    job.finishedAt = result.finishedAt;
    job.result = result;
    job.progress = null;
    history.unshift(toHistoryEntry(result));
    history = history.slice(0, HISTORY_MAX);
    saveHistory();
  })();
  return true;
}

// ---------- Automated Background Monitoring ----------
function clearAutoTimer() {
  if (autoTimer) {
    clearTimeout(autoTimer);
    autoTimer = null;
  }
  nextRunAt = null;
}

function scheduleAuto() {
  clearAutoTimer();
  if (!settings.auto) return;
  const delay = settings.intervalMin * 60000;
  nextRunAt = Date.now() + delay;
  autoTimer = setTimeout(() => {
    if (!job || job.status !== 'running') startJob('light');
    scheduleAuto();
  }, delay);
  if (autoTimer.unref) autoTimer.unref();
}

// ---------- HTTP Helpers ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit = 65536) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function statusPayload() {
  return {
    settings,
    nextRunAt: nextRunAt ? new Date(nextRunAt).toISOString() : null,
    path: pathCfg,
    job,
    last: history[0] || null,
  };
}

// ---------- Route Handlers ----------
async function handleRun(method, p, req, res) {
  if (method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  }
  const body = (await readBody(req)) || {};
  const started = startJob('full', { downloadSize: body.downloadSize, uploadSize: body.uploadSize });
  if (!started) {
    sendJson(res, 409, { error: 'busy', message: 'A test is already running' });
    return true;
  }
  sendJson(res, 200, { started: true });
  return true;
}

async function handleAuto(method, p, req, res) {
  if (method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  }
  const body = (await readBody(req)) || {};
  if (typeof body.auto !== 'boolean') {
    sendJson(res, 400, { error: 'auto (boolean) is required' });
    return true;
  }
  settings.auto = body.auto;
  if (body.intervalMin !== undefined) {
    if (!INTERVALS.includes(body.intervalMin)) {
      sendJson(res, 400, { error: `intervalMin must be one of ${INTERVALS.join(', ')}` });
      return true;
    }
    settings.intervalMin = body.intervalMin;
  }
  saveSettings();
  scheduleAuto();
  console.log(`[speedtest] auto=${settings.auto} intervalMin=${settings.intervalMin}`);
  sendJson(res, 200, { ok: true, ...statusPayload() });
  return true;
}

function handleStatus(method, p, req, res) {
  sendJson(res, 200, statusPayload());
  return true;
}

function handleHistory(method, p, req, res) {
  sendJson(res, 200, { history });
  return true;
}

function handleSummary(method, p, req, res) {
  const { settings: s, nextRunAt: n, last } = statusPayload();
  sendJson(res, 200, { settings: s, nextRunAt: n, last, running: !!(job && job.status === 'running') });
  return true;
}

// ---------- Plugin Export ----------
const speedtestPlugin = {
  name: PLUGIN_NAME,
  version: '1.5.0',
  description:
    'Diagnostic tool for monitoring the actual outbound route of AIClient2API (default route or configured PROXY_URL). ' +
    'Measures exit IP, GeoIP/ISP, DNS latency, multi-probe ping, jitter, and download/upload throughput. ' +
    'Includes automated light health checks and real-time UI. ' +
    'Page: <a href="/speedtest.html">open speedtest</a>',
  type: 'middleware',
  _priority: 9500,

  init(config) {
    const url = config && config.PROXY_URL;
    const providers = (config && config.PROXY_ENABLED_PROVIDERS) || [];
    if (url) {
      try {
        pathAgent = createProxyAgent(url);
        pathCfg = { mode: 'proxy', url, providers };
      } catch (e) {
        pathAgent = false;
        pathCfg = { mode: 'direct', url: null, providers, error: e.message };
        console.log(`[speedtest] proxy agent init failed, falling back to direct: ${e.message}`);
      }
    } else {
      pathAgent = false;
      pathCfg = { mode: 'direct', url: null, providers };
    }
    loadState();
    scheduleAuto();
    console.log(`[speedtest] init: path=${pathCfg.mode}${pathCfg.url ? ` (${pathCfg.url})` : ''} auto=${settings.auto} intervalMin=${settings.intervalMin} history=${history.length}`);
  },

  destroy() {
    clearAutoTimer();
    if (pathAgent && pathAgent.destroy) pathAgent.destroy();
    pathAgent = false;
  },

  routes: [
    // Register specific sub-routes before the base route
    { method: 'POST', path: '/api/speedtest/run', handler: handleRun },
    { method: 'POST', path: '/api/speedtest/auto', handler: handleAuto },
    { method: 'GET', path: '/api/speedtest/status', handler: handleStatus },
    { method: 'GET', path: '/api/speedtest/history', handler: handleHistory },
    { method: 'GET', path: '/api/speedtest', handler: handleSummary },
  ],

  staticPaths: ['speedtest.html'],
};

export default speedtestPlugin;
