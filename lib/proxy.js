import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';

export function redactProxyUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol + '//' + url.host;
  } catch {
    return 'configured proxy';
  }
}

export function createProxyAgent(value) {
  const url = new URL(value);
  if (['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(url.protocol)) {
    return new SocksProxyAgent(url);
  }
  if (['http:', 'https:'].includes(url.protocol)) return new HttpsProxyAgent(url);
  throw new Error('Unsupported proxy protocol: ' + url.protocol);
}
