import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mbps } from '../lib/network.js';
import { createStorage } from '../lib/storage.js';
import { createJobManager } from '../lib/job-manager.js';

test('mbps converts bytes and elapsed milliseconds to megabits per second', () => {
  assert.equal(mbps(1_000_000, 1000), 8);
  assert.equal(mbps(0, 1000), 0);
  assert.equal(mbps(1000, 0), null);
});

test('storage persists settings and history and restores valid values', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'speedtest-storage-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const settingsFile = path.join(directory, 'settings.json');
  const historyFile = path.join(directory, 'history.json');
  const storage = createStorage({ directory, settingsFile, historyFile, historyMax: 2 });

  storage.saveSettings({ auto: true, intervalMin: 30 });
  storage.saveHistory([{ id: 1 }, { id: 2 }, { id: 3 }]);

  const settings = { auto: false, intervalMin: 15 };
  const history = storage.load(settings);
  assert.deepEqual(settings, { auto: true, intervalMin: 30 });
  assert.deepEqual(history, [{ id: 1 }, { id: 2 }]);
});

test('job manager records a successful light test and rejects concurrent runs', async () => {
  const state = { job: null, history: [] };
  let savedHistory = null;
  const network = {
    collectInfo: async () => ({ ip: '203.0.113.1' }),
    probeSet: async () => ({ dead: false, avgMs: 20, jitterMs: 2 }),
    measureDownload: async () => ({ bytes: 1024, mbps: 10 }),
    measureUpload: async () => ({ bytes: 1024, mbps: 5 }),
  };
  const manager = createJobManager({
    state,
    getPathCfg: () => ({ mode: 'direct', display: 'direct' }),
    network,
    saveHistory: (history) => { savedHistory = history; },
  });

  assert.equal(manager.startJob('light', {}, 'auto'), true);
  assert.equal(manager.startJob('light', {}, 'manual'), false);

  for (let attempt = 0; attempt < 20 && state.job.status === 'running'; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.equal(state.job.status, 'done');
  assert.equal(state.job.result.status, 'success');
  assert.equal(state.job.result.source, 'auto');
  assert.equal(state.history.length, 1);
  assert.equal(savedHistory.length, 1);
});

test('job manager marks a test partial when download measurement fails', async () => {
  const state = { job: null, history: [] };
  const network = {
    collectInfo: async () => ({}),
    probeSet: async () => ({ dead: false, avgMs: 20 }),
    measureDownload: async () => null,
    measureUpload: async () => null,
  };
  const manager = createJobManager({
    state,
    getPathCfg: () => ({ mode: 'direct', display: 'direct' }),
    network,
    saveHistory: () => {},
  });

  manager.startJob('light');
  for (let attempt = 0; attempt < 20 && state.job.status === 'running'; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.equal(state.job.status, 'partial');
  assert.equal(state.job.result.status, 'partial');
  assert.equal(state.job.result.ok, false);
});
