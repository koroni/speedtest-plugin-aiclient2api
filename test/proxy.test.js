import test from 'node:test';
import assert from 'node:assert/strict';
import { createProxyAgent, redactProxyUrl } from '../index.js';

test('creates an agent for SOCKS5 proxies', () => {
  const agent = createProxyAgent('socks5h://user:secret@example.com:1080');
  assert.equal(typeof agent.addRequest, 'function');
  agent.destroy();
});

test('creates an agent for HTTP and HTTPS proxy URLs', () => {
  for (const url of ['http://proxy.example:8080', 'https://proxy.example:8443']) {
    const agent = createProxyAgent(url);
    assert.equal(typeof agent.addRequest, 'function');
    agent.destroy();
  }
});

test('rejects unsupported proxy protocols', () => {
  assert.throws(() => createProxyAgent('ftp://proxy.example'), /Unsupported proxy protocol/);
});

test('redacts proxy credentials from the display URL', () => {
  assert.equal(redactProxyUrl('http://alice:secret@proxy.example:8080'), 'http://proxy.example:8080');
  assert.equal(redactProxyUrl('socks5h://alice:secret@proxy.example:1080'), 'socks5h://proxy.example:1080');
});
