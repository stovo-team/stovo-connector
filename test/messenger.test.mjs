import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessengerClient } from '../src/messenger.mjs';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('Messenger client uses bearer auth and enforces the configured chat allowlist', async () => {
  const calls = [];
  const client = createMessengerClient({
    apiBaseUrl: 'https://messenger.example', accessToken: 'access', refreshToken: 'refresh', allowedChatIds: new Set(['chat-1']),
    fetchImpl: async (url, init) => { calls.push({ url, init }); return jsonResponse({ id: 'message-1' }); },
  });
  await client.send('chat-1', 'hello', 'operation-1', { final: false });
  assert.equal(calls[0].init.headers.Authorization, 'Bearer access');
  assert.equal(calls[0].init.headers['X-Stovo-Operation-Id'], 'operation-1');
  await assert.rejects(client.history('other'), /not allowed/);
});

test('Messenger client rotates expired session tokens and persists them', async () => {
  const calls = [];
  let rotated;
  const client = createMessengerClient({
    apiBaseUrl: 'https://messenger.example', accessToken: 'expired', refreshToken: 'refresh-old', allowedChatIds: new Set(['chat-1']),
    onTokens: async (tokens) => { rotated = tokens; },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/auth/refresh')) return jsonResponse({ accessToken: 'access-new', refreshToken: 'refresh-new' });
      if (calls.length === 1) return jsonResponse({}, 401);
      return jsonResponse({ id: 'me-1' });
    },
  });
  assert.deepEqual(await client.me(), { id: 'me-1' });
  assert.deepEqual(rotated, { accessToken: 'access-new', refreshToken: 'refresh-new' });
  assert.equal(calls[1].init.headers['X-Refresh-Token'], 'refresh-old');
  assert.equal(calls[2].init.headers.Authorization, 'Bearer access-new');
});
