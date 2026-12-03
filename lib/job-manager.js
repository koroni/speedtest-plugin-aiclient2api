import dns from 'node:dns';
import {
  DL_DIRECT, DL_PROXY, JOB_DEADLINE_MS, STEP_CAPS,
  STEPS_FULL, STEPS_LIGHT, UL_SIZES, URLS,
} from './constants.js';

function toHistoryEntry(result) {
  const latency = result.latency && result.latency.cloudflare;
  return {
    at: result.finishedAt,
    kind: result.kind,
    source: result.source,
    status: result.status,
    ok: !!result.ok,
    ip: (result.info && result.info.ip) || null,
    loc: (result.info && result.info.loc) || null,
    colo: (result.info && result.info.colo) || null,
    latencyAvgMs: latency ? latency.avgMs : null,
    jitterMs: latency ? latency.jitterMs : null,
    downMbps: result.download ? result.download.mbps : null,
    error: result.error || null,
    result,
  };
}

export function createJobManager({ state, getPathCfg, network, saveHistory }) {
  function updateDetail(context, value) {
    if (state.job && state.job.id === context.id && state.job.progress) {
      state.job.progress.detail = value;
    }
  }

  function startJob(kind, options = {}, source = 'manual') {
    if (state.job && state.job.status === 'running') return false;

    const steps = kind === 'full' ? STEPS_FULL : STEPS_LIGHT;
    const controller = new AbortController();
    const context = {
      id: Date.now() + '-' + Math.random(),
      controller,
      signal: controller.signal,
    };

    state.job = {
      id: context.id,
      controller,
      kind,
      source,
      status: 'running',
      step: null,
      steps,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      result: null,
      progress: null,
    };

    const result = {
      kind,
      source,
      startedAt: state.job.startedAt,
      warning: [],
      steps: [],
      status: 'running',
    };
    state.job.result = result;
    let deadlineTimer;

    const runStep = async (name, operation) => {
      if (context.signal.aborted) throw new Error('job cancelled');

      result.steps.push(name);
      const capMs = STEP_CAPS[name] || 60000;
      if (state.job && state.job.id === context.id) {
        state.job.step = name;
        state.job.progress = {
          stepIndex: result.steps.length,
          totalSteps: steps.length,
          step: name,
          startedAt: new Date().toISOString(),
          endsAt: new Date(Date.now() + capMs).toISOString(),
          detail: '',
        };
      }

      let timer;
      try {
        return await Promise.race([
          operation(),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error("step '" + name + "' timed out (" + Math.round(capMs / 1000) + 's)'));
            }, capMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    (async () => {
      try {
        deadlineTimer = setTimeout(() => controller.abort(), JOB_DEADLINE_MS);
        const pathCfg = getPathCfg();
        const via = pathCfg.mode === 'proxy' ? 'via ' + pathCfg.display : 'direct (default route)';

        result.info = await runStep('info', () => network.collectInfo(result, context));

        if (kind === 'full') {
          await runStep('dns', async () => {
            const started = performance.now();
            try {
              await dns.promises.lookup('speed.cloudflare.com');
              if (!context.signal.aborted) result.dnsMs = Math.round(performance.now() - started);
            } catch (error) {
              result.warning.push('local DNS failed: ' + error.message);
            }
          });
        }

        result.latency = await runStep('latency', async () => {
          const count = kind === 'full' ? 6 : 4;
          const cloudflare = await network.probeSet(URLS.cloudflare, count, 'cloudflare', context);
          if (cloudflare.dead) {
            throw new Error('connection is DOWN: all ' + count + ' Cloudflare latency probes failed (' + via + ')');
          }
          const latency = { cloudflare };
          if (kind === 'full') {
            latency.gstatic = await network.probeSet(URLS.gstatic, count, 'gstatic', context);
          }
          return latency;
        });

        result.download = await runStep('download', () => {
          const sizes = pathCfg.mode === 'proxy' ? DL_PROXY : DL_DIRECT;
          const bytes = kind === 'full'
            ? (sizes[options.downloadSize] || sizes[5] || 5 * 1024 ** 2)
            : 1024 ** 2;
          return network.measureDownload(bytes, result, context);
        });

        if (kind === 'full') {
          result.upload = await runStep('upload', () =>
            network.measureUpload(UL_SIZES[options.uploadSize] || UL_SIZES[2], result, context));
        }

        if (context.signal.aborted) {
          throw new Error('overall job deadline exceeded or job cancelled');
        }

        const complete = !!result.latency?.cloudflare
          && !!result.download
          && (kind !== 'full' || !!result.upload);
        result.status = complete ? 'success' : 'partial';
        result.ok = complete;
        if (!complete) result.warning.push('One or more required measurement stages did not complete.');
        result.finishedAt = new Date().toISOString();
        state.job.status = complete ? 'done' : 'partial';
      } catch (error) {
        result.ok = false;
        result.status = 'failed';
        result.error = error.message;
        result.finishedAt = new Date().toISOString();
        if (state.job && state.job.id === context.id) {
          state.job.status = 'error';
          state.job.error = error.message;
        }
      } finally {
        clearTimeout(deadlineTimer);
        if (state.job && state.job.id === context.id) {
          state.job.finishedAt = result.finishedAt || new Date().toISOString();
          result.finishedAt = state.job.finishedAt;
          state.job.result = result;
          state.job.progress = null;
          state.history.unshift(toHistoryEntry(result));
          state.history = state.history.slice(0, 50);
          saveHistory(state.history);
        }
      }
    })();

    return true;
  }

  function cancelActiveJob(reason = 'plugin stopped') {
    if (!state.job || state.job.status !== 'running') return;
    state.job.controller.abort();
    state.job.status = 'error';
    state.job.error = reason;
  }

  return { startJob, cancelActiveJob };
}
