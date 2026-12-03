import https from 'node:https';
import dns from 'node:dns';
import { URLS } from './constants.js';

export function mbps(bytes, milliseconds) {
  return milliseconds ? +((bytes * 8) / (milliseconds / 1000) / 1e6).toFixed(2) : null;
}

export function createNetwork({ getAgent, getPathCfg, updateDetail, request: requestOverride = null, lookup = dns.promises.lookup }) {
  function timedRequest(url, options = {}) {
    const {
      method = 'GET',
      body = null,
      headers = {},
      idleTimeoutMs = 10000,
      totalMs = null,
      keepBody = false,
      onProgress = null,
      signal = null,
      expectedStatus = (status) => status >= 200 && status < 300,
    } = options;

    return new Promise((resolve) => {
      const started = performance.now();
      let settled = false;
      let tcpMs = null;
      let tlsMs = null;
      let timer = null;
      let request;

      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', abort);
        resolve(value);
      };

      const abort = () => {
        if (request) request.destroy(new Error('job cancelled'));
        finish({
          ok: false,
          error: 'job cancelled',
          bytes: 0,
          totalMs: Math.round(performance.now() - started),
        });
      };

      if (signal && signal.aborted) {
        abort();
        return;
      }

      try {
        request = https.request(new URL(url), {
          method,
          headers,
          agent: getAgent(),
          timeout: idleTimeoutMs,
        }, (response) => {
          const ttfbMs = performance.now() - started;
          let bytes = 0;
          const chunks = [];

          response.on('data', (chunk) => {
            bytes += chunk.length;
            if (keepBody) chunks.push(chunk);
            if (onProgress && !(signal && signal.aborted)) onProgress(bytes);
          });

          response.on('end', () => {
            const status = response.statusCode || 0;
            const ok = expectedStatus(status);
            finish({
              ok,
              status,
              error: ok ? null : 'HTTP ' + status,
              tcpMs: tcpMs === null ? null : Math.round(tcpMs),
              tlsMs: tlsMs === null ? null : Math.round(tlsMs),
              ttfbMs: Math.round(ttfbMs),
              totalMs: Math.round(performance.now() - started),
              bytes,
              body: keepBody ? Buffer.concat(chunks) : null,
            });
          });

          response.on('error', (error) => finish({
            ok: false,
            status: response.statusCode,
            bytes,
            error: error.message,
            totalMs: Math.round(performance.now() - started),
          }));
        });
      } catch (error) {
        finish({ ok: false, error: error.message, bytes: 0, totalMs: 0 });
        return;
      }

      if (signal) signal.addEventListener('abort', abort, { once: true });
      request.on('socket', (socket) => {
        socket.on('connect', () => { tcpMs = performance.now() - started; });
        socket.on('secureConnect', () => { tlsMs = performance.now() - started; });
      });
      request.on('timeout', () => request.destroy(new Error('idle timeout')));
      request.on('error', (error) => finish({
        ok: false,
        error: error.message,
        tcpMs: tcpMs === null ? null : Math.round(tcpMs),
        tlsMs: tlsMs === null ? null : Math.round(tlsMs),
        totalMs: Math.round(performance.now() - started),
        bytes: 0,
      }));

      if (totalMs) timer = setTimeout(() => request.destroy(new Error('request timeout')), totalMs);
      if (body) request.write(body);
      request.end();
    });
  }

  const request = requestOverride || timedRequest;

  async function measureDns(context) {
    const pathCfg = getPathCfg() || {};
    if (pathCfg.proxyConfigured && pathCfg.mode !== 'proxy') {
      throw new Error('Configured proxy is unavailable; refusing to run DNS locally');
    }

    if (pathCfg.mode === 'proxy') {
      updateDetail(context, 'DNS-over-HTTPS via proxy…');
      const queryUrl = new URL(URLS.doh);
      queryUrl.searchParams.set('name', 'speed.cloudflare.com');
      queryUrl.searchParams.set('type', 'A');
      const response = await request(queryUrl.toString(), {
        idleTimeoutMs: 8000,
        totalMs: 10000,
        keepBody: true,
        signal: context.signal,
        headers: { Accept: 'application/dns-json' },
        expectedStatus: (status) => status === 200,
      });
      if (!response.ok) throw new Error(response.error || 'DoH request failed');

      let payload;
      try {
        payload = JSON.parse(response.body.toString());
      } catch {
        throw new Error('DoH resolver returned invalid JSON');
      }
      if (payload.Status !== 0 || !Array.isArray(payload.Answer) || payload.Answer.length === 0) {
        throw new Error('DoH resolver returned no DNS answer (status ' + payload.Status + ')');
      }
      return { ms: response.totalMs, mode: 'proxy-doh', resolver: 'Cloudflare DoH' };
    }

    updateDetail(context, 'system DNS lookup…');
    const started = performance.now();
    await lookup('speed.cloudflare.com');
    return { ms: Math.round(performance.now() - started), mode: 'system', resolver: 'system DNS' };
  }

  async function probeSet(url, count, label, context) {
    const probes = [];
    let failures = 0;
    let skipped = 0;
    let consecutive = 0;

    for (let index = 0; index < count; index++) {
      if (context.signal.aborted) throw new Error('job cancelled');
      updateDetail(context, label + ': probe ' + (index + 1) + '/' + count);
      const response = await request(url, {
        idleTimeoutMs: 8000,
        totalMs: 10000,
        headers: { 'Cache-Control': 'no-cache' },
        signal: context.signal,
        expectedStatus: (status) => status === 204,
      });

      if (response.ok) {
        probes.push({ tcpMs: response.tcpMs, tlsMs: response.tlsMs, ttfbMs: response.ttfbMs });
        consecutive = 0;
      } else {
        failures++;
        consecutive++;
        if (consecutive >= 2 && index < count - 1) {
          skipped = count - 1 - index;
          break;
        }
      }
    }

    const times = probes.map((probe) => probe.ttfbMs).sort((a, b) => a - b);
    let jitterMs = null;
    if (probes.length > 1) {
      let sum = 0;
      for (let index = 1; index < probes.length; index++) {
        sum += Math.abs(probes[index].ttfbMs - probes[index - 1].ttfbMs);
      }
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
      minMs: times.length ? times[0] : null,
      avgMs: times.length ? Math.round(times.reduce((sum, value) => sum + value, 0) / times.length) : null,
      maxMs: times.length ? times[times.length - 1] : null,
      jitterMs,
      probes,
    };
  }

  async function collectInfo(result, context) {
    const info = {
      ip: null, loc: null, colo: null, tls: null, http: null,
      ttfbMs: null, traceFailed: false,
    };
    updateDetail(context, 'trace…');
    const trace = await request(URLS.trace, {
      idleTimeoutMs: 10000,
      totalMs: 15000,
      keepBody: true,
      signal: context.signal,
      expectedStatus: (status) => status === 200,
    });

    if (!trace.ok) {
      info.traceFailed = true;
      result.warning.push('trace failed: ' + (trace.error || 'HTTP ' + trace.status));
      return info;
    }

    const values = {};
    for (const line of trace.body.toString().split('\n')) {
      const separator = line.indexOf('=');
      if (separator > 0) values[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
    }
    info.ip = values.ip || null;
    info.loc = values.loc || null;
    info.colo = values.colo || null;
    info.tls = values.tls || null;
    info.http = values.http || null;
    info.ttfbMs = trace.ttfbMs;

    if (info.ip) {
      updateDetail(context, 'whois ' + info.ip + '…');
      const whois = await timedRequest(URLS.ipinfo + encodeURIComponent(info.ip), {
        idleTimeoutMs: 10000,
        totalMs: 15000,
        keepBody: true,
        signal: context.signal,
      });
      try {
        if (!whois.ok) throw new Error(whois.error || 'lookup failed');
        const data = JSON.parse(whois.body.toString());
        if (data && data.success !== false) {
          info.country = data.country || null;
          info.city = data.city || null;
          info.isp = (data.connection && (data.connection.isp || data.connection.org)) || null;
          info.asn = (data.connection && data.connection.asn) || null;
        }
      } catch {
        result.warning.push('ipwho.is unavailable (ISP/ASN unknown)');
      }
    }
    return info;
  }

  async function measureDownload(bytes, result, context) {
    updateDetail(context, 'downloading ' + bytes + ' bytes…');
    const started = performance.now();
    const pathCfg = getPathCfg();
    const response = await request(URLS.download + bytes, {
      idleTimeoutMs: 30000,
      totalMs: pathCfg.mode === 'proxy' ? 180000 : 150000,
      signal: context.signal,
      expectedStatus: (status) => status === 200,
      onProgress: (received) => {
        if (context.signal.aborted) return;
        const elapsed = Math.max(1, performance.now() - started);
        result.download = {
          requestedBytes: bytes,
          bytes: received,
          totalMs: Math.round(elapsed),
          mbps: mbps(received, elapsed),
          inProgress: true,
        };
      },
    });
    if (!response.ok) {
      result.warning.push('download failed: ' + (response.error || 'HTTP ' + response.status));
      return null;
    }
    return {
      requestedBytes: bytes,
      bytes: response.bytes,
      ttfbMs: response.ttfbMs,
      totalMs: response.totalMs,
      mbps: mbps(response.bytes, response.totalMs),
    };
  }

  async function measureUpload(bytes, result, context) {
    updateDetail(context, 'uploading ' + bytes + ' bytes…');
    const payload = Buffer.alloc(bytes, 0x61);
    result.upload = { bytes: 0, totalMs: 0, mbps: null, inProgress: true };
    const response = await timedRequest(URLS.upload, {
      method: 'POST',
      body: payload,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes) },
      idleTimeoutMs: 30000,
      totalMs: 90000,
      signal: context.signal,
      expectedStatus: (status) => [200, 201, 204].includes(status),
    });
    if (!response.ok) {
      result.warning.push('upload failed: ' + (response.error || 'HTTP ' + response.status));
      return null;
    }
    return { bytes, totalMs: response.totalMs, mbps: mbps(bytes, response.totalMs) };
  }

  return { timedRequest, probeSet, collectInfo, measureDns, measureDownload, measureUpload };
}
