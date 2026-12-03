// Messenger client backed by the Stovo MCP server (Streamable HTTP, stateless).
// It uses the same connector bearer token as the agent's MCP configuration, so no
// separate Messenger account, session tokens or realtime socket are required.

export function createMcpMessengerClient({ mcpUrl, token, allowedChatIds = null, fetchImpl = fetch, timeoutMs = 20_000 }) {
  let url;
  try { url = new URL(String(mcpUrl ?? '')); } catch { throw new Error('Stovo MCP URL must be an absolute HTTP(S) URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Stovo MCP URL must be an absolute HTTP(S) URL without credentials');
  if (!token || typeof token !== 'string') throw new Error('Stovo MCP token is required');
  let nextId = 1;

  async function rpc(method, params) {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) throw new McpAuthError(response.status);
    if (!response.ok) throw new Error(`Stovo MCP request failed (${response.status})`);
    const message = parseRpcBody(await response.text(), response.headers.get('content-type') ?? '');
    if (message.error) throw new Error(`Stovo MCP error: ${String(message.error.message ?? 'unknown').slice(0, 200)}`);
    return message.result;
  }

  async function tool(name, args = {}) {
    const result = await rpc('tools/call', { name, arguments: args });
    if (result?.isError) throw new Error(`Stovo tool ${name} failed: ${toolText(result).slice(0, 200)}`);
    if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
    const text = toolText(result);
    try { return JSON.parse(text); } catch { throw new Error(`Stovo tool ${name} returned an unreadable response`); }
  }

  function assertChat(chatId) {
    if (allowedChatIds && !allowedChatIds.has(chatId)) throw new Error('Messenger chat is not allowed');
  }

  return {
    async status() {
      const status = await tool('stovo_connection_status');
      const connector = status?.connector ?? {};
      return { state: status?.state ?? 'unknown', nextAction: status?.nextAction ?? '', space: status?.space ?? null, connector };
    },
    async listChats() {
      const result = await tool('stovo_list_chats');
      const chats = Array.isArray(result) ? result : (result?.chats ?? []);
      return chats.map((chat) => ({ id: String(chat.id ?? chat.chatId ?? ''), title: typeof chat.title === 'string' ? chat.title : (typeof chat.name === 'string' ? chat.name : ''), type: chat.type ?? '' })).filter((chat) => chat.id);
    },
    // Messages are returned oldest first, matching stovo_get_chat_history.
    async history(chatId, { before, limit = 30 } = {}) {
      assertChat(chatId);
      const args = { chat_id: chatId, limit: Math.min(100, Math.max(1, limit)) };
      if (before) args.before_message_id = before;
      const result = await tool('stovo_get_chat_history', args);
      return { messages: Array.isArray(result?.messages) ? result.messages : [], hasMore: Boolean(result?.hasMore) };
    },
    async send(chatId, content) {
      assertChat(chatId);
      return tool('stovo_send_message', { chat_id: chatId, content });
    },
    async edit(chatId, messageId, content) {
      assertChat(chatId);
      return tool('stovo_edit_message', { message_id: messageId, content });
    },
  };
}

export class McpAuthError extends Error {
  constructor(status) {
    super(`Stovo rejected the MCP token (${status}). The connection may have been revoked, disabled or regenerated.`);
    this.name = 'McpAuthError';
    this.status = status;
  }
}

function toolText(result) {
  return (result?.content ?? []).filter((item) => item?.type === 'text').map((item) => String(item.text ?? '')).join('\n');
}

export function parseRpcBody(body, contentType) {
  if (/text\/event-stream/i.test(contentType) || /^\s*(event|data):/m.test(body) && !body.trimStart().startsWith('{')) {
    let last = null;
    for (const line of body.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      try { last = JSON.parse(data); } catch { /* ignore non-JSON events */ }
    }
    if (!last) throw new Error('Stovo MCP returned an empty event stream');
    return last;
  }
  try { return JSON.parse(body); } catch { throw new Error('Stovo MCP returned an unreadable response'); }
}
