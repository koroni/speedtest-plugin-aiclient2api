export const PLUGIN_NAME = 'speedtest';
export const PLUGIN_VERSION = '1.5.1';
export const HISTORY_MAX = 50;
export const INTERVALS = [5, 15, 30, 60];

export const URLS = {
  cloudflare: 'https://cp.cloudflare.com/generate_204',
  gstatic: 'https://www.gstatic.com/generate_204',
  trace: 'https://www.cloudflare.com/cdn-cgi/trace',
  doh: 'https://cloudflare-dns.com/dns-query',
  ipinfo: 'https://ipwho.is/',
  download: 'https://speed.cloudflare.com/__down?bytes=',
  upload: 'https://speed.cloudflare.com/__up',
};

export const DL_DIRECT = { 5: 5 * 1024 ** 2, 25: 25 * 1024 ** 2, 100: 100 * 1024 ** 2 };
export const DL_PROXY = { 1: 1024 ** 2, 5: 5 * 1024 ** 2, 25: 25 * 1024 ** 2 };
export const UL_SIZES = { 2: 2 * 1024 ** 2, 10: 10 * 1024 ** 2 };
export const STEP_CAPS = { info: 75000, dns: 12000, latency: 160000, download: 210000, upload: 100000 };
export const JOB_DEADLINE_MS = 560000;
export const STEPS_FULL = ['info', 'dns', 'latency', 'download', 'upload'];
export const STEPS_LIGHT = ['info', 'latency', 'download'];
