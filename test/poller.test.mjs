import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoller } from '../src/poller.mjs';

function fixture({ cursor = null, cursorTime = null, pages }) {
  const handled = [];
  const cursors = new Map(cursor ? [['chat-1', cursor]] : []);
  const cursorTimes = new Map(cursorTime ? [['chat-1', cursorTime]] : []);
  let call = 0;
  return {
    handled, cursors,
    poller: createPoller({
      chatIds: ['chat-1'],
      messenger: { history: async () => ({ messages: pages[Math.min(call++, pages.length - 1)] }) },
      bridge: { handleMessage: async (message) => { handled.push(message.id); } },
      journal: {
        cursorFor: (id) => cursors.get(id) ?? null,
        cursorTimeFor: (id) => cursorTimes.get(id) ?? null,
        setCursor: async (id, value, time) => { cursors.set(id, value); if (time) cursorTimes.set(id, time); },
      },
      sleep: async () => {},
    }),
  };
}

const m = (id) => ({ id, chatId: 'chat-1', senderId: 'u', content: id });

test('first run baselines to the latest message and never replays history', async () => {
  const { poller, handled, cursors } = fixture({ pages: [[m('a'), m('b')], [m('a'), m('b'), m('c')]] });
  await poller.pollOnce();
  assert.deepEqual(handled, []);
  assert.equal(cursors.get('chat-1'), 'b');
  await poller.pollOnce();
  assert.deepEqual(handled, ['c']);
});

test('messages after the saved cursor are handled once, in order', async () => {
  const { poller, handled } = fixture({ cursor: 'a', pages: [[m('a'), m('b'), m('c')], [m('a'), m('b'), m('c')]] });
  await poller.pollOnce();
  await poller.pollOnce();
  assert.deepEqual(handled, ['b', 'c']);
});

test('newer messages are handled when Messenger returns them before older bot messages', async () => {
  const cursor = m('bot-reply');
  cursor.createdAt = '2026-12-04T09:33:10.965Z';
  const newerMention = m('new-mention');
  newerMention.createdAt = '2026-12-04T10:53:11.416Z';
  const olderReply = m('older-reply');
  olderReply.createdAt = '2026-12-04T09:17:15.557Z';
  const olderInterrupt = m('older-interrupt');
  olderInterrupt.createdAt = '2026-12-04T09:32:01.352Z';
  const page = [newerMention, olderReply, olderInterrupt, cursor];
  const { poller, handled, cursors } = fixture({ cursor: 'bot-reply', pages: [page, page] });

  await poller.pollOnce();
  await poller.pollOnce();

  assert.deepEqual(handled, ['new-mention']);
  assert.equal(cursors.get('chat-1'), 'new-mention');
});

test('a cursor that scrolled out of the page rebaselines instead of replaying', async () => {
  const { poller, handled, cursors } = fixture({ cursor: 'gone', pages: [[m('x'), m('y')]] });
  await poller.pollOnce();
  assert.deepEqual(handled, []);
  assert.equal(cursors.get('chat-1'), 'y');
});

test('a slow message handler does not block polling', async () => {
  let release;
  const handled = [];
  const poller = createPoller({
    chatIds: ['chat-1'],
    messenger: { history: async () => ({ messages: [m('a'), m('b'), m('c')] }) },
    bridge: { handleMessage: (message) => { handled.push(message.id); return message.id === 'b' ? new Promise((resolve) => { release = resolve; }) : Promise.resolve(); } },
    journal: { cursorFor: () => 'a', setCursor: async () => {} },
    sleep: async () => {},
  });
  await poller.pollOnce();
  assert.deepEqual(handled, ['b', 'c']);
  release();
});

test('poll failures are logged and polling recovers', async () => {
  const events = [];
  let calls = 0;
  const poller = createPoller({
    chatIds: ['chat-1'], intervalMs: 1,
    messenger: { history: async () => { if (calls++ < 2) throw new Error('network down'); poller.stop(); return { messages: [] }; } },
    bridge: { handleMessage: async () => {} },
    journal: { cursorFor: () => null, setCursor: async () => {} },
    logger: (event) => events.push(event),
    sleep: async () => {},
  });
  await poller.start();
  assert.deepEqual(events, ['poll-failed', 'poll-recovered']);
});
