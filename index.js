// AIClient2API Speedtest plugin.
import https from 'node:https';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';

const PLUGIN_NAME = 'speedtest';
const DIR = path.join(process.cwd(), 'configs');
const SETTINGS_FILE = path.join(DIR, 'speedtest-settings.json');
const HISTORY_FILE = path.join(DIR, 'speedtest-history.json');
const HISTORY_MAX = 50;
const INTERVALS = [5, 15, 30, 60];
const URLS = {
  cloudflare: 'https://cp.cloudflare.com/generate_204',
  gstatic: 'https://www.gstatic.com/generate_204',
  trace: 'https://www.cloudflare.com/cdn-cgi/trace',
  ipinfo: 'https://ipwho.is/',
  download: 'https://speed.cloudflare.com/__down?bytes=',
  upload: 'https://speed.cloudflare.com/__up',
};
const DL_DIRECT = { 5: 5 * 1024 ** 2, 25: 25 * 1024 ** 2, 100: 100 * 1024 ** 2 };
const DL_PROXY = { 1: 1024 ** 2, 5: 5 * 1024 ** 2, 25: 25 * 1024 ** 2 };
const UL_SIZES = { 2: 2 * 1024 ** 2, 10: 10 * 1024 ** 2 };
const STEP_CAPS = { info: 75000, dns: 12000, latency: 160000, download: 210000, upload: 100000 };
const JOB_DEADLINE_MS = 560000;
const STEPS_FULL = ['info', 'dns', 'latency', 'download', 'upload'];
const STEPS_LIGHT = ['info', 'latency', 'download'];

let settings = { auto: false, intervalMin: 15 };
let history = [];
let job = null;
let autoTimer = null;
let nextRunAt = null;
let pathAgent = false;
let pathCfg = { mode: 'direct', display: 'direct (default route)', providers: [] };

function redactProxyUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol + '//' + u.host;
  } catch { return 'configured proxy'; }
}
function createProxyAgent(value) {
  const u = new URL(value);
  if (['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(u.protocol)) return new SocksProxyAgent(u);
  if (['http:', 'https:'].includes(u.protocol)) return new HttpsProxyAgent(u);
  throw new Error('Unsupported proxy protocol: ' + u.protocol);
}
function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJsonAtomic(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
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
    fs.mkdirSync(DIR, { recursive: true });
    saveJsonAtomic(SETTINGS_FILE, { ...settings, updatedAt: new Date().toISOString() });
  } catch (e) { console.log('[speedtest] settings save failed: ' + e.message); }
}
function saveHistory() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    saveJsonAtomic(HISTORY_FILE, history);
  } catch (e) { console.log('[speedtest] history save failed: ' + e.message); }
}

function timedRequest(url, options = {}) {
  const {
    method = 'GET', body = null, headers = {}, idleTimeoutMs = 10000,
    totalMs = null, keepBody = false, onProgress = null, signal = null,
    expectedStatus = (s) => s >= 200 && s < 300,
  } = options;
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false, tcpMs = null, tlsMs = null, timer = null, req;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      resolve(value);
    };
    const abort = () => {
      if (req) req.destroy(new Error('job cancelled'));
      finish({ ok: false, error: 'job cancelled', bytes: 0, totalMs: Math.round(performance.now() - started) });
    };
    if (signal && signal.aborted) { abort(); return; }
    try {
      req = https.request(new URL(url), { method, headers, agent: pathAgent, timeout: idleTimeoutMs }, (res) => {
        const ttfbMs = performance.now() - started;
        let bytes = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (keepBody) chunks.push(chunk);
          if (onProgress && !(signal && signal.aborted)) onProgress(bytes);
        });
        res.on('end', () => {
          const status = res.statusCode || 0;
          const ok = expectedStatus(status);
          finish({
            ok, status, error: ok ? null : 'HTTP ' + status,
            tcpMs: tcpMs === null ? null : Math.round(tcpMs),
            tlsMs: tlsMs === null ? null : Math.round(tlsMs),
            ttfbMs: Math.round(ttfbMs), totalMs: Math.round(performance.now() - started),
            bytes, body: keepBody ? Buffer.concat(chunks) : null,
          });
        });
        res.on('error', (e) => finish({ ok: false, status: res.statusCode, bytes, error: e.message, totalMs: Math.round(performance.now() - started) }));
      });
    } catch (e) { finish({ ok: false, error: e.message, bytes: 0, totalMs: 0 }); return; }
    if (signal) signal.addEventListener('abort', abort, { once: true });
    req.on('socket', (s) => {
      s.on('connect', () => { tcpMs = performance.now() - started; });
      s.on('secureConnect', () => { tlsMs = performance.now() - started; });
    });
    req.on('timeout', () => req.destroy(new Error('idle timeout')));
    req.on('error', (e) => finish({
      ok: false, error: e.message,
      tcpMs: tcpMs === null ? null : Math.round(tcpMs),
      tlsMs: tlsMs === null ? null : Math.round(tlsMs),
      totalMs: Math.round(performance.now() - started), bytes: 0,
    }));
    if (totalMs) timer = setTimeout(() => req.destroy(new Error('request timeout')), totalMs);
    if (body) req.write(body);
    req.end();
  });
}
function mbps(bytes, ms) { return ms ? +((bytes * 8) / (ms / 1000) / 1e6).toFixed(2) : null; }
function detail(ctx, value) {
  if (job && job.id === ctx.id && job.progress) job.progress.detail = value;
}
async function probeSet(url, count, label, ctx) {
  const probes = [];
  let failures = 0, skipped = 0, consecutive = 0;
  for (let i = 0; i < count; i++) {
    if (ctx.signal.aborted) throw new Error('job cancelled');
    detail(ctx, label + ': probe ' + (i + 1) + '/' + count);
    const r = await timedRequest(url, {
      idleTimeoutMs: 8000, totalMs: 10000, headers: { 'Cache-Control': 'no-cache' },
      signal: ctx.signal, expectedStatus: (s) => s === 204,
    });
    if (r.ok) { probes.push({ tcpMs: r.tcpMs, tlsMs: r.tlsMs, ttfbMs: r.ttfbMs }); consecutive = 0; }
    else {
      failures++; consecutive++;
      if (consecutive >= 2 && i < count - 1) { skipped = count - 1 - i; break; }
    }
  }
  const times = probes.map((p) => p.ttfbMs).sort((a, b) => a - b);
  let jitterMs = null;
  if (probes.length > 1) {
    let sum = 0;
    for (let i = 1; i < probes.length; i++) sum += Math.abs(probes[i].ttfbMs - probes[i - 1].ttfbMs);
    jitterMs = Math.round(sum / (probes.length - 1));
  }
  return {
    url, label, count, ok: probes.length, failures, skipped, dead: probes.length === 0,
    minMs: times.length ? times[0] : null,
    avgMs: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
    maxMs: times.length ? times[times.length - 1] : null, jitterMs, probes,
  };
}
async function collectInfo(result, ctx) {
  const info = { ip: null, loc: null, colo: null, tls: null, http: null, ttfbMs: null, traceFailed: false };
  detail(ctx, 'trace…');
  const trace = await timedRequest(URLS.trace, {
    idleTimeoutMs: 10000, totalMs: 15000, keepBody: true, signal: ctx.signal,
    expectedStatus: (s) => s === 200,
  });
  if (!trace.ok) {
    info.traceFailed = true;
    result.warning.push('trace failed: ' + (trace.error || 'HTTP ' + trace.status));
    return info;
  }
  const kv = {};
  for (const line of trace.body.toString().split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  info.ip = kv.ip || null; info.loc = kv.loc || null; info.colo = kv.colo || null;
  info.tls = kv.tls || null; info.http = kv.http || null; info.ttfbMs = trace.ttfbMs;
  if (info.ip) {
    detail(ctx, 'whois ' + info.ip + '…');
    const who = await timedRequest(URLS.ipinfo + encodeURIComponent(info.ip), {
      idleTimeoutMs: 10000, totalMs: 15000, keepBody: true, signal: ctx.signal,
    });
    try {
      if (!who.ok) throw new Error(who.error || 'lookup failed');
      const j = JSON.parse(who.body.toString());
      if (j && j.success !== false) {
        info.country = j.country || null; info.city = j.city || null;
        info.isp = (j.connection && (j.connection.isp || j.connection.org)) || null;
        info.asn = (j.connection && j.connection.asn) || null;
      }
    } catch { result.warning.push('ipwho.is unavailable (ISP/ASN unknown)'); }
  }
  return info;
}
async function measureDownload(bytes, result, ctx) {
  detail(ctx, 'downloading ' + bytes + ' bytes…');
  const started = performance.now();
  const r = await timedRequest(URLS.download + bytes, {
    idleTimeoutMs: 30000, totalMs: pathCfg.mode === 'proxy' ? 180000 : 150000,
    signal: ctx.signal, expectedStatus: (s) => s === 200,
    onProgress: (received) => {
      if (ctx.signal.aborted) return;
      const ms = Math.max(1, performance.now() - started);
      result.download = { requestedBytes: bytes, bytes: received, totalMs: Math.round(ms), mbps: mbps(received, ms), inProgress: true };
    },
  });
  if (!r.ok) { result.warning.push('download failed: ' + (r.error || 'HTTP ' + r.status)); return null; }
  return { requestedBytes: bytes, bytes: r.bytes, ttfbMs: r.ttfbMs, totalMs: r.totalMs, mbps: mbps(r.bytes, r.totalMs) };
}
async function measureUpload(bytes, result, ctx) {
  detail(ctx, 'uploading ' + bytes + ' bytes…');
  const payload = Buffer.alloc(bytes, 0x61);
  result.upload = { bytes: 0, totalMs: 0, mbps: null, inProgress: true };
  const r = await timedRequest(URLS.upload, {
    method: 'POST', body: payload,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes) },
    idleTimeoutMs: 30000, totalMs: 90000, signal: ctx.signal,
    expectedStatus: (s) => [200, 201, 204].includes(s),
  });
  if (!r.ok) { result.warning.push('upload failed: ' + (r.error || 'HTTP ' + r.status)); return null; }
  return { bytes, totalMs: r.totalMs, mbps: mbps(bytes, r.totalMs) };
}
function toHistoryEntry(r) {
  const lat = r.latency && r.latency.cloudflare;
  return {
    at: r.finishedAt, kind: r.kind, source: r.source, status: r.status, ok: !!r.ok,
    ip: (r.info && r.info.ip) || null, loc: (r.info && r.info.loc) || null, colo: (r.info && r.info.colo) || null,
    latencyAvgMs: lat ? lat.avgMs : null, jitterMs: lat ? lat.jitterMs : null,
    downMbps: r.download ? r.download.mbps : null, error: r.error || null, result: r,
  };
}
function startJob(kind, opts = {}, source = 'manual') {
  if (job && job.status === 'running') return false;
  const steps = kind === 'full' ? STEPS_FULL : STEPS_LIGHT;
  const controller = new AbortController();
  const ctx = { id: Date.now() + '-' + Math.random(), controller, signal: controller.signal };
  job = {
    id: ctx.id, controller, kind, source, status: 'running', step: null, steps,
    startedAt: new Date().toISOString(), finishedAt: null, error: null, result: null, progress: null,
  };
  const result = { kind, source, startedAt: job.startedAt, warning: [], steps: [], status: 'running' };
  job.result = result;
  let deadlineTimer;
  const runStep = async (name, fn) => {
    if (ctx.signal.aborted) throw new Error('job cancelled');
    result.steps.push(name);
    const capMs = STEP_CAPS[name] || 60000;
    if (job && job.id === ctx.id) {
      job.step = name;
      job.progress = {
        stepIndex: result.steps.length, totalSteps: steps.length, step: name,
        startedAt: new Date().toISOString(), endsAt: new Date(Date.now() + capMs).toISOString(), detail: '',
      };
    }
    let timer;
    try {
      return await Promise.race([
        fn(),
        new Promise((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error("step '" + name + "' timed out (" + Math.round(capMs / 1000) + 's)')); }, capMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
  };
  (async () => {
    try {
      deadlineTimer = setTimeout(() => controller.abort(), JOB_DEADLINE_MS);
      const via = pathCfg.mode === 'proxy' ? 'via ' + pathCfg.display : 'direct (default route)';
      result.info = await runStep('info', () => collectInfo(result, ctx));
      if (kind === 'full') {
        await runStep('dns', async () => {
          const t0 = performance.now();
          try {
            await dns.promises.lookup('speed.cloudflare.com');
            if (!ctx.signal.aborted) result.dnsMs = Math.round(performance.now() - t0);
          } catch (e) { result.warning.push('local DNS failed: ' + e.message); }
        });
      }
      result.latency = await runStep('latency', async () => {
        const n = kind === 'full' ? 6 : 4;
        const cf = await probeSet(URLS.cloudflare, n, 'cloudflare', ctx);
        if (cf.dead) throw new Error('connection is DOWN: all ' + n + ' Cloudflare latency probes failed (' + via + ')');
        const out = { cloudflare: cf };
        if (kind === 'full') out.gstatic = await probeSet(URLS.gstatic, n, 'gstatic', ctx);
        return out;
      });
      result.download = await runStep('download', () => {
        const sizes = pathCfg.mode === 'proxy' ? DL_PROXY : DL_DIRECT;
        const bytes = kind === 'full' ? (sizes[opts.downloadSize] || sizes[5] || 5 * 1024 ** 2) : 1024 ** 2;
        return measureDownload(bytes, result, ctx);
      });
      if (kind === 'full') {
        result.upload = await runStep('upload', () => measureUpload(UL_SIZES[opts.uploadSize] || UL_SIZES[2], result, ctx));
      }
      if (ctx.signal.aborted) throw new Error('overall job deadline exceeded or job cancelled');
      const complete = !!result.latency?.cloudflare && !!result.download && (kind !== 'full' || !!result.upload);
      result.status = complete ? 'success' : 'partial';
      result.ok = complete;
      if (!complete) result.warning.push('One or more required measurement stages did not complete.');
      result.finishedAt = new Date().toISOString();
      job.status = complete ? 'done' : 'partial';
    } catch (e) {
      result.ok = false; result.status = 'failed'; result.error = e.message;
      result.finishedAt = new Date().toISOString();
      if (job && job.id === ctx.id) { job.status = 'error'; job.error = e.message; }
    } finally {
      clearTimeout(deadlineTimer);
      if (job && job.id === ctx.id) {
        job.finishedAt = result.finishedAt || new Date().toISOString();
        result.finishedAt = job.finishedAt;
        job.result = result; job.progress = null;
        history.unshift(toHistoryEntry(result));
        history = history.slice(0, HISTORY_MAX);
        saveHistory();
      }
    }
  })();
  return true;
}

function clearAutoTimer() {
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = null; nextRunAt = null;
}
function scheduleAuto() {
  clearAutoTimer();
  if (!settings.auto) return;
  nextRunAt = Date.now() + settings.intervalMin * 60000;
  autoTimer = setTimeout(() => {
    if (!job || job.status !== 'running') startJob('light', {}, 'auto');
    scheduleAuto();
  }, settings.intervalMin * 60000);
  if (autoTimer.unref) autoTimer.unref();
}
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, limit = 65536) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { resolve(null); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}
function statusPayload() {
  const saved = history[0] && history[0].result;
  const restored = !job && saved ? {
    kind: saved.kind, source: saved.source,
    status: saved.status === 'success' ? 'done' : saved.status === 'partial' ? 'partial' : 'error',
    steps: saved.steps || [], result: saved, finishedAt: saved.finishedAt, error: saved.error || null,
  } : null;
  return { settings, nextRunAt: nextRunAt ? new Date(nextRunAt).toISOString() : null, path: pathCfg, job: job || restored, last: history[0] || null };
}
async function handleRun(method, p, req, res) {
  if (method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
  const body = (await readBody(req)) || {};
  if (!startJob('full', { downloadSize: body.downloadSize, uploadSize: body.uploadSize }, 'manual')) {
    sendJson(res, 409, { error: 'busy', message: 'A test is already running' }); return true;
  }
  sendJson(res, 200, { started: true }); return true;
}
async function handleAuto(method, p, req, res) {
  if (method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
  const body = (await readBody(req)) || {};
  if (typeof body.auto !== 'boolean') { sendJson(res, 400, { error: 'auto (boolean) is required' }); return true; }
  if (body.intervalMin !== undefined && !INTERVALS.includes(body.intervalMin)) {
    sendJson(res, 400, { error: 'intervalMin must be one of ' + INTERVALS.join(', ') }); return true;
  }
  settings.auto = body.auto;
  if (body.intervalMin !== undefined) settings.intervalMin = body.intervalMin;
  saveSettings(); scheduleAuto();
  sendJson(res, 200, { ok: true, ...statusPayload() }); return true;
}
function handleStatus(method, p, req, res) { sendJson(res, 200, statusPayload()); return true; }
function handleHistory(method, p, req, res) { sendJson(res, 200, { history }); return true; }
function handleSummary(method, p, req, res) {
  const s = statusPayload();
  sendJson(res, 200, { settings: s.settings, nextRunAt: s.nextRunAt, last: s.last, running: !!(job && job.status === 'running') });
  return true;
}

const speedtestPlugin = {
  name: PLUGIN_NAME, version: '1.5.1',
  description: 'Outbound route diagnostics for AIClient2API (direct or configured PROXY_URL), with latency, DNS and throughput measurements. <a href="/speedtest.html">open speedtest</a>',
  type: 'middleware', _priority: 9500,
  init(config) {
    const proxyUrl = config && config.PROXY_URL;
    const providers = Array.isArray(config && config.PROXY_ENABLED_PROVIDERS) ? config.PROXY_ENABLED_PROVIDERS : [];
    if (proxyUrl) {
      try {
        pathAgent = createProxyAgent(proxyUrl);
        pathCfg = { mode: 'proxy', display: redactProxyUrl(proxyUrl), providers };
      } catch (e) {
        pathAgent = false;
        pathCfg = { mode: 'direct', display: 'direct (fallback)', providers, error: 'invalid or unsupported proxy configuration', proxyConfigured: true };
        console.log('[speedtest] proxy initialization failed; using direct route (details suppressed)');
      }
    } else {
      pathAgent = false;
      pathCfg = { mode: 'direct', display: 'direct (default route)', providers, proxyConfigured: false };
    }
    loadState(); scheduleAuto();
    console.log('[speedtest] init: path=' + pathCfg.mode + ' (' + pathCfg.display + ') auto=' + settings.auto + ' intervalMin=' + settings.intervalMin + ' history=' + history.length);
  },
  destroy() {
    clearAutoTimer();
    if (job && job.status === 'running') {
      job.controller.abort(); job.status = 'error'; job.error = 'plugin stopped';
    }
    if (pathAgent && pathAgent.destroy) pathAgent.destroy();
    pathAgent = false;
  },
  routes: [
    { method: 'POST', path: '/api/speedtest/run', handler: handleRun },
    { method: 'POST', path: '/api/speedtest/auto', handler: handleAuto },
    { method: 'GET', path: '/api/speedtest/status', handler: handleStatus },
    { method: 'GET', path: '/api/speedtest/history', handler: handleHistory },
    { method: 'GET', path: '/api/speedtest', handler: handleSummary },
  ],
  staticPaths: ['speedtest.html'],
};
export { createProxyAgent, redactProxyUrl };
export default speedtestPlugin;
