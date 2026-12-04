// Polls allowed chats for new messages and feeds them to the bridge.
// MCP has no push channel, so the bridge asks for the latest page on an interval.
import { McpAuthError } from './mcp.mjs';

export function createPoller({ messenger, bridge, journal, chatIds, intervalMs = 2000, pageSize = 30, logger = () => {}, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const ids = [...chatIds];
  const lastSeen = new Map();
  const lastSeenTimes = new Map();
  let stopped = false;
  let failures = 0;
  let loop = null;

  async function pollChat(chatId) {
    const { messages } = await messenger.history(chatId, { limit: pageSize });
    const cursor = lastSeen.get(chatId) ?? journal.cursorFor(chatId);
    const timestamp = (message) => {
      const value = Date.parse(message?.createdAt ?? '');
      return Number.isFinite(value) ? value : null;
    };
    const latest = messages.reduce((newest, message) => {
      const currentTime = timestamp(message);
      if (currentTime === null) return newest;
      return !newest || currentTime >= timestamp(newest) ? message : newest;
    }, null) ?? messages.at(-1);
    if (!cursor) {
      // First run: never act on history that predates the bridge.
      if (latest?.id) {
        lastSeen.set(chatId, String(latest.id));
        if (latest.createdAt) lastSeenTimes.set(chatId, latest.createdAt);
        await journal.setCursor(chatId, String(latest.id), latest.createdAt);
      }
      else lastSeen.set(chatId, '');
      return;
    }
    const cursorMessage = messages.find((message) => String(message.id) === cursor);
    const cursorTime = lastSeenTimes.get(chatId) ?? journal.cursorTimeFor?.(chatId) ?? cursorMessage?.createdAt;
    const cursorTimestamp = cursorTime ? Date.parse(cursorTime) : null;
    if (Number.isFinite(cursorTimestamp) && messages.length > 0 && messages.every((message) => timestamp(message) !== null)) {
      const newMessages = messages
        .filter((message) => timestamp(message) > cursorTimestamp)
        .sort((a, b) => timestamp(a) - timestamp(b));
      for (const message of newMessages) {
        const messageId = String(message.id);
        lastSeen.set(chatId, messageId);
        lastSeenTimes.set(chatId, message.createdAt);
        await journal.setCursor(chatId, messageId, message.createdAt);
        // Do not await: a Codex turn can run for minutes and approvals must still be polled.
        void bridge.handleMessage(message).catch((error) => logger('handle-message-failed', { chatId, error: String(error?.message ?? error).slice(0, 200) }));
      }
      return;
    }
    const index = messages.findIndex((message) => String(message.id) === cursor);
    if (index < 0) {
      if (latest?.id) {
        logger('poll-cursor-not-found', { chatId });
        lastSeen.set(chatId, String(latest.id));
        if (latest.createdAt) lastSeenTimes.set(chatId, latest.createdAt);
        await journal.setCursor(chatId, String(latest.id), latest.createdAt);
      }
      return;
    }
    for (const message of messages.slice(index + 1)) {
      lastSeen.set(chatId, String(message.id));
      if (message.createdAt) lastSeenTimes.set(chatId, message.createdAt);
      await journal.setCursor(chatId, String(message.id), message.createdAt);
      // Do not await: a Codex turn can run for minutes and approvals must still be polled.
      void bridge.handleMessage(message).catch((error) => logger('handle-message-failed', { chatId, error: String(error?.message ?? error).slice(0, 200) }));
    }
  }

  async function tick() {
    for (const chatId of ids) {
      if (stopped) return;
      await pollChat(chatId);
    }
  }

  async function run() {
    while (!stopped) {
      try {
        await tick();
        if (failures > 0) logger('poll-recovered', {});
        failures = 0;
      } catch (error) {
        failures += 1;
        if (failures === 1 || failures % 30 === 0) logger('poll-failed', { error: String(error?.message ?? error).slice(0, 200), auth: error instanceof McpAuthError });
      }
      await sleep(Math.min(30_000, intervalMs * (failures > 0 ? 2 ** Math.min(failures, 4) : 1)));
    }
  }

  return {
    pollOnce: tick,
    start() { if (!loop) loop = run(); return loop; },
    stop() { stopped = true; },
  };
}
