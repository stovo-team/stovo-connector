import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBridgeConfig, buildSystemdUnit, codexConfigPath, parseSetupArgs, readStovoMcpEntry, runSetup } from '../src/setup.mjs';
import { validateConfig } from '../src/core.mjs';

const toml = `model = "gpt"\n\n[mcp_servers.stovo-messenger]\nurl = "https://app.example/s/abc/mcp"\n\n[mcp_servers.stovo-messenger.http_headers]\nAuthorization = "Bearer tok-123"\n\n[mcp_servers.other]\nurl = "https://other"\n`;
const status = { state: 'ready', connector: { actorUserId: 'bot-1', alias: 'codex', createdBy: 'human-1' } };

test('reads the Stovo MCP entry from a Codex config and ignores other servers', () => {
  assert.deepEqual(readStovoMcpEntry(toml), { url: 'https://app.example/s/abc/mcp', token: 'tok-123' });
  assert.equal(readStovoMcpEntry('[mcp_servers.other]\nurl = "x"\n'), null);
  assert.equal(readStovoMcpEntry('[mcp_servers.stovo-messenger]\nurl = "x"\n'), null);
  assert.deepEqual(readStovoMcpEntry('[mcp_servers."stovo-messenger"]\nurl = "u"\n[mcp_servers."stovo-messenger".http_headers]\nAuthorization = "Bearer t"\n'), { url: 'u', token: 't' });
});

test('resolves the Codex config path from CODEX_HOME or the home directory', () => {
  assert.equal(codexConfigPath({ CODEX_HOME: '/x/codex' }, '/home/u'), '/x/codex/config.toml');
  assert.equal(codexConfigPath({}, '/home/u'), '/home/u/.codex/config.toml');
});

test('builds a valid config from Stovo status without asking the user for IDs', () => {
  const config = buildBridgeConfig({ mcpUrl: 'https://app.example/mcp', status, chats: [{ id: 'chat-1' }], dir: '/home/u/.stovo-connector' });
  assert.equal(config.botUserId, 'bot-1');
  assert.equal(config.trigger, '@codex');
  assert.deepEqual(config.chats, [{ id: 'chat-1', workspace: '/home/u/.stovo-connector/workspace', approverIds: ['human-1'] }]);
  assert.doesNotThrow(() => validateConfig(config));
  const multi = buildBridgeConfig({ mcpUrl: 'u', status, chats: [{ id: 'a' }, { id: 'b' }], dir: '/d' });
  assert.deepEqual(multi.chats.map((chat) => chat.workspace), ['/d/workspaces/a', '/d/workspaces/b']);
  assert.doesNotThrow(() => validateConfig(multi));
});

test('config build keeps an existing workspace and rejects unsafe or ambiguous input', () => {
  const kept = buildBridgeConfig({ mcpUrl: 'u', status, chats: [{ id: 'chat-1' }], dir: '/d', existing: { chats: [{ id: 'chat-1', workspace: '/work/project' }] } });
  assert.equal(kept.chats[0].workspace, '/work/project');
  assert.throws(() => buildBridgeConfig({ mcpUrl: 'u', status, chats: [], dir: '/d' }), /No chats/);
  assert.throws(() => buildBridgeConfig({ mcpUrl: 'u', status, chats: [{ id: 'a' }, { id: 'b' }], dir: '/d', workspaceOverride: '/w' }), /exactly one/);
  assert.throws(() => buildBridgeConfig({ mcpUrl: 'u', status, chats: [{ id: 'a' }], dir: '/d', workspaceOverride: '/d' }), /private directory/);
  assert.throws(() => buildBridgeConfig({ mcpUrl: 'u', status: { connector: { alias: 'x' } }, chats: [{ id: 'a' }], dir: '/d' }), /too old/);
});

test('parses setup options and rejects unknown ones', () => {
  assert.deepEqual(parseSetupArgs(['--dir', '/x', '--no-service', '--no-policy']), { dir: '/x', workspace: null, service: false, policy: false });
  assert.throws(() => parseSetupArgs(['--bogus']), /unknown/);
  assert.throws(() => parseSetupArgs(['--dir']), /requires a path/);
});

test('systemd unit restarts on failure and quotes paths', () => {
  const unit = buildSystemdUnit({ node: '/usr/bin/node', script: '/opt/my app/bin/x.mjs', configPath: '/h/config.json' });
  assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/opt\/my app\/bin\/x\.mjs" "\/h\/config\.json"/);
  assert.match(unit, /Restart=on-failure/);
});

test('setup writes a private config and token file and never prints the token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stovo-setup-'));
  const codexConfig = join(root, 'codex.toml');
  await writeFile(codexConfig, toml);
  const lines = [];
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const name = JSON.parse(init.body).params.name;
    const structuredContent = name === 'stovo_connection_status' ? { state: 'ready', connector: status.connector } : { chats: [{ id: 'chat-1', type: 'group', title: 'Allowed chat' }, { id: 'arch-1', type: 'archive', title: 'Allowed chat' }] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent } }), { headers: { 'Content-Type': 'application/json' } });
  };
  const dir = join(root, 'bridge');
  const result = await runSetup(['--dir', dir, '--no-service', '--no-policy'], { env: {}, home: root, codexConfig, fetchImpl, out: (line) => lines.push(line), run: (...args) => { calls.push(args); return { status: 0 }; } });
  const config = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.equal(config.botUserId, 'bot-1');
  assert.deepEqual(config.chats.map((chat) => chat.id), ['chat-1']);
  assert.equal(config.chats[0].workspace, join(dir, 'workspace'));
  assert.equal((await stat(config.chats[0].workspace)).isDirectory(), true);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'private', 'mcp-token.json'), 'utf8')), { token: 'tok-123' });
  assert.equal((await stat(join(dir, 'private', 'mcp-token.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'config.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'private'))).mode & 0o777, 0o700);
  assert.equal(lines.some((line) => line.includes('tok-123')), false);
  assert.equal(JSON.stringify(config).includes('tok-123'), false);
  assert.equal(calls.length, 0);
  assert.equal(result.serviceOk, false);
});

test('setup explains how to finish step 1 when Codex has no Stovo MCP entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stovo-setup-'));
  await mkdir(join(root, '.codex'));
  await writeFile(join(root, '.codex', 'config.toml'), 'model = "x"\n');
  await assert.rejects(runSetup(['--dir', join(root, 'b'), '--no-service', '--no-policy'], { env: {}, home: root, out: () => {} }), /Configure MCP/);
});
