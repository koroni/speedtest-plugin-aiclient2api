import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';

export function normalizeProxyUrlForRemoteDns(value) {
  const url = new URL(value);

  // socks-proxy-agent resolves targets locally for these schemes.
  // Switch to the SOCKS remote-DNS variants so destination hostnames
  // are sent to the proxy instead of being resolved on this host.
  if (url.protocol === 'socks5:') url.protocol = 'socks5h:';
  if (url.protocol === 'socks4:') url.protocol = 'socks4a:';

  return url;
}

export function redactProxyUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol + '//' + url.host;
  } catch {
    return 'configured proxy';
  }
}

export function createProxyAgent(value) {
  const url = normalizeProxyUrlForRemoteDns(value);
  if (['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(url.protocol)) {
    return new SocksProxyAgent(url);
  }
  if (['http:', 'https:'].includes(url.protocol)) return new HttpsProxyAgent(url);
  throw new Error('Unsupported proxy protocol: ' + url.protocol);
}
