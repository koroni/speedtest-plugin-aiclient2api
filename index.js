import path from 'node:path';
import {
  HISTORY_MAX, INTERVALS, PLUGIN_NAME, PLUGIN_VERSION,
} from './lib/constants.js';
import { createProxyAgent, redactProxyUrl } from './lib/proxy.js';
import { createStorage } from './lib/storage.js';
import { createNetwork } from './lib/network.js';
import { createJobManager } from './lib/job-manager.js';

const CONFIG_DIR = path.join(process.cwd(), 'configs');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'speedtest-settings.json');
const HISTORY_FILE = path.join(CONFIG_DIR, 'speedtest-history.json');

const settings = { auto: false, intervalMin: 15 };
const state = { job: null, history: [] };
let autoTimer = null;
let nextRunAt = null;
let pathAgent = false;
let pathCfg = {
  mode: 'direct',
  display: 'direct (default route)',
  providers: [],
};

const storage = createStorage({
  directory: CONFIG_DIR,
  settingsFile: SETTINGS_FILE,
  historyFile: HISTORY_FILE,
  historyMax: HISTORY_MAX,
});

const network = createNetwork({
  getAgent: () => pathAgent,
  getPathCfg: () => pathCfg,
  updateDetail: (context, value) => {
    if (state.job && state.job.id === context.id && state.job.progress) {
      state.job.progress.detail = value;
    }
  },
});

const jobs = createJobManager({
  state,
  getPathCfg: () => pathCfg,
  network,
  saveHistory: (history) => storage.saveHistory(history),
});

function clearAutoTimer() {
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = null;
  nextRunAt = null;
}

function scheduleAuto() {
  clearAutoTimer();
  if (!settings.auto) return;

  nextRunAt = Date.now() + settings.intervalMin * 60000;
  autoTimer = setTimeout(() => {
    if (!state.job || state.job.status !== 'running') {
      jobs.startJob('light', {}, 'auto');
    }
    scheduleAuto();
  }, settings.intervalMin * 60000);
  if (autoTimer.unref) autoTimer.unref();
}

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(body);
}

function readBody(request, limit = 65536) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        resolve(null);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
      } catch {
        resolve(null);
      }
    });
    request.on('error', () => resolve(null));
  });
}

function statusPayload() {
  const latest = state.history[0] && state.history[0].result;
  const restored = !state.job && latest ? {
    kind: latest.kind,
    source: latest.source,
    status: latest.status === 'success' ? 'done' : latest.status === 'partial' ? 'partial' : 'error',
    steps: latest.steps || [],
    result: latest,
    finishedAt: latest.finishedAt,
    error: latest.error || null,
  } : null;

  return {
    settings,
    nextRunAt: nextRunAt ? new Date(nextRunAt).toISOString() : null,
    path: pathCfg,
    job: state.job || restored,
    last: state.history[0] || null,
  };
}

async function handleRun(method, pathname, request, response) {
  if (method !== 'POST') {
    sendJson(response, 405, { error: 'method not allowed' });
    return true;
  }
  const body = (await readBody(request)) || {};
  if (!jobs.startJob('full', {
    downloadSize: body.downloadSize,
    uploadSize: body.uploadSize,
  }, 'manual')) {
    sendJson(response, 409, { error: 'busy', message: 'A test is already running' });
    return true;
  }
  sendJson(response, 200, { started: true });
  return true;
}

async function handleAuto(method, pathname, request, response) {
  if (method !== 'POST') {
    sendJson(response, 405, { error: 'method not allowed' });
    return true;
  }
  const body = (await readBody(request)) || {};
  if (typeof body.auto !== 'boolean') {
    sendJson(response, 400, { error: 'auto (boolean) is required' });
    return true;
  }
  if (body.intervalMin !== undefined && !INTERVALS.includes(body.intervalMin)) {
    sendJson(response, 400, { error: 'intervalMin must be one of ' + INTERVALS.join(', ') });
    return true;
  }

  settings.auto = body.auto;
  if (body.intervalMin !== undefined) settings.intervalMin = body.intervalMin;
  storage.saveSettings(settings);
  scheduleAuto();
  sendJson(response, 200, { ok: true, ...statusPayload() });
  return true;
}

function handleStatus(method, pathname, request, response) {
  sendJson(response, 200, statusPayload());
  return true;
}

function handleHistory(method, pathname, request, response) {
  sendJson(response, 200, { history: state.history });
  return true;
}

function handleSummary(method, pathname, request, response) {
  const status = statusPayload();
  sendJson(response, 200, {
    settings: status.settings,
    nextRunAt: status.nextRunAt,
    last: status.last,
    running: !!(state.job && state.job.status === 'running'),
  });
  return true;
}

const speedtestPlugin = {
  name: PLUGIN_NAME,
  version: PLUGIN_VERSION,
  description: 'Outbound route diagnostics for AIClient2API (direct or configured PROXY_URL), with latency, DNS and throughput measurements. <a href="/speedtest.html">open speedtest</a>',
  type: 'middleware',
  _priority: 9500,

  init(config) {
    const proxyUrl = config && config.PROXY_URL;
    const providers = Array.isArray(config && config.PROXY_ENABLED_PROVIDERS)
      ? config.PROXY_ENABLED_PROVIDERS
      : [];

    if (proxyUrl) {
      try {
        pathAgent = createProxyAgent(proxyUrl);
        pathCfg = { mode: 'proxy', display: redactProxyUrl(proxyUrl), providers };
      } catch {
        pathAgent = false;
        pathCfg = {
          mode: 'direct',
          display: 'direct (fallback)',
          providers,
          error: 'invalid or unsupported proxy configuration',
          proxyConfigured: true,
        };
        console.log('[speedtest] proxy initialization failed; using direct route (details suppressed)');
      }
    } else {
      pathAgent = false;
      pathCfg = {
        mode: 'direct',
        display: 'direct (default route)',
        providers,
        proxyConfigured: false,
      };
    }

    state.history = storage.load(settings);
    scheduleAuto();
    console.log('[speedtest] init: path=' + pathCfg.mode
      + ' (' + pathCfg.display + ') auto=' + settings.auto
      + ' intervalMin=' + settings.intervalMin
      + ' history=' + state.history.length);
  },

  destroy() {
    clearAutoTimer();
    jobs.cancelActiveJob('plugin stopped');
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
