import fs from 'node:fs';

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJsonAtomic(file, value) {
  const tempFile = file + '.tmp';
  fs.writeFileSync(tempFile, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tempFile, file);
}

export function createStorage({ directory, settingsFile, historyFile, historyMax = 50 }) {
  function load(settings) {
    const savedSettings = loadJson(settingsFile, {});
    if (typeof savedSettings.auto === 'boolean') settings.auto = savedSettings.auto;
    if ([5, 15, 30, 60].includes(savedSettings.intervalMin)) {
      settings.intervalMin = savedSettings.intervalMin;
    }
    const savedHistory = loadJson(historyFile, []);
    return Array.isArray(savedHistory) ? savedHistory.slice(0, historyMax) : [];
  }

  function saveSettings(settings) {
    try {
      fs.mkdirSync(directory, { recursive: true });
      saveJsonAtomic(settingsFile, { ...settings, updatedAt: new Date().toISOString() });
    } catch (error) {
      console.log('[speedtest] settings save failed: ' + error.message);
    }
  }

  function saveHistory(history) {
    try {
      fs.mkdirSync(directory, { recursive: true });
      saveJsonAtomic(historyFile, history);
    } catch (error) {
      console.log('[speedtest] history save failed: ' + error.message);
    }
  }

  return { load, saveSettings, saveHistory };
}
