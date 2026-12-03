import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpMessengerClient, McpAuthError, parseRpcBody } from '../src/mcp.mjs';

function rpcResponse(structuredContent, { sse = false, isError = false } = {}) {
  const message = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, isError } };
  return sse
    ? new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    : new Response(JSON.stringify(message), { headers: { 'Content-Type': 'application/json' } });
}

test('MCP client calls tools with the connector bearer token and parses JSON and SSE replies', async () => {
  const calls = [];
  const client = createMcpMessengerClient({
    mcpUrl: 'https://app.example/s/abc/mcp', token: 'secret-token', allowedChatIds: new Set(['chat-1']),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), headers: init.headers, body });
      if (body.params.name === 'stovo_get_chat_history') return rpcResponse({ chatId: 'chat-1', messages: [{ id: 'm1' }], hasMore: false }, { sse: true });
      if (body.params.name === 'stovo_list_chats') return rpcResponse({ chats: [{ id: 'chat-1', type: 'group', title: 'Allowed chat' }] });
      return rpcResponse({ id: 'sent-1', content: 'hi' });
    },
  });
  assert.deepEqual(await client.history('chat-1', { limit: 5 }), { messages: [{ id: 'm1' }], hasMore: false });
  assert.deepEqual(await client.listChats(), [{ id: 'chat-1', title: 'Allowed chat', type: 'group' }]);
  assert.equal((await client.send('chat-1', 'hi')).id, 'sent-1');
  assert.equal(calls[0].url, 'https://app.example/s/abc/mcp');
  assert.equal(calls[0].headers.Authorization, 'Bearer secret-token');
  assert.deepEqual(calls[0].body.params, { name: 'stovo_get_chat_history', arguments: { chat_id: 'chat-1', limit: 5 } });
  assert.deepEqual(calls[2].body.params.arguments, { chat_id: 'chat-1', content: 'hi' });
});

test('MCP client enforces the chat allowlist and reports revoked tokens', async () => {
  const client = createMcpMessengerClient({ mcpUrl: 'https://app.example/mcp', token: 't', allowedChatIds: new Set(['chat-1']), fetchImpl: async () => new Response('', { status: 401 }) });
  await assert.rejects(client.history('other'), /not allowed/);
  await assert.rejects(client.send('other', 'x'), /not allowed/);
  await assert.rejects(client.history('chat-1'), McpAuthError);
});

test('MCP client surfaces tool errors without leaking the token', async () => {
  const client = createMcpMessengerClient({ mcpUrl: 'https://app.example/mcp', token: 'secret-token', fetchImpl: async () => rpcResponse('permission denied', { isError: true }) });
  await assert.rejects(client.edit('c', 'm', 'x'), (error) => /failed/.test(error.message) && !error.message.includes('secret-token'));
});

test('MCP client rejects unsafe URLs', () => {
  assert.throws(() => createMcpMessengerClient({ mcpUrl: 'ftp://x/mcp', token: 't' }), /HTTP/);
  assert.throws(() => createMcpMessengerClient({ mcpUrl: 'https://user:pw@x/mcp', token: 't' }), /credentials/);
  assert.throws(() => createMcpMessengerClient({ mcpUrl: 'https://x/mcp', token: '' }), /token/);
});

test('parseRpcBody reads the last JSON event of a stream', () => {
  assert.deepEqual(parseRpcBody('data: {"a":1}\n\ndata: {"a":2}\n', 'text/event-stream'), { a: 2 });
  assert.throws(() => parseRpcBody('not json', 'application/json'), /unreadable/);
});
