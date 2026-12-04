import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { buildBridgeConfig, codexConfigPath, parseSetupArgs, readStovoMcpEntry, runSetup } from '../src/setup.mjs';
import { buildLaunchAgentPlist, buildSystemdUnit, buildWindowsTaskXml, installUserService } from '../src/service.mjs';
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
  const config = buildBridgeConfig({ mcpUrl: 'https://app.example/mcp', status, chats: [{ id: 'chat-1' }], dir: '/home/u/.stovo-connector', workspaceDefault: '/home/u/project' });
  assert.equal(config.botUserId, 'bot-1');
  assert.equal(config.trigger, '@codex');
  assert.deepEqual(config.chats, [{ id: 'chat-1', workspace: '/home/u/project', approverIds: ['human-1'] }]);
  assert.doesNotThrow(() => validateConfig(config));
  const multi = buildBridgeConfig({ mcpUrl: 'u', status, chats: [{ id: 'a' }, { id: 'b' }], dir: '/d', workspaceDefault: '/work/project' });
  assert.deepEqual(multi.chats.map((chat) => chat.workspace), ['/work/project/.stovo-connector-workspaces/a', '/work/project/.stovo-connector-workspaces/b']);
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
  assert.deepEqual(parseSetupArgs(['--dir', '/x', '--no-service']), { dir: '/x', workspace: null, service: false });
  assert.throws(() => parseSetupArgs(['--bogus']), /unknown/);
  assert.throws(() => parseSetupArgs(['--dir']), /requires a path/);
});

test('systemd unit restarts and quotes paths while preserving PATH', () => {
  const unit = buildSystemdUnit({ node: '/usr/bin/node', script: '/opt/my app/bin/x.mjs', configPath: '/h/config.json', path: '/usr/bin:/home/u/.local/bin' });
  assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/opt\/my app\/bin\/x\.mjs" "\/h\/config\.json"/);
  assert.match(unit, /Environment=PATH="\/usr\/bin:\/home\/u\/\.local\/bin"/);
  assert.match(unit, /Restart=always/);
});

test('LaunchAgent plist starts at login, keeps alive, and escapes user paths', () => {
  const plist = buildLaunchAgentPlist({ node: '/usr/bin/node', script: '/home/u/my app/bridge.mjs', configPath: '/home/u/config.json', home: '/home/u', path: '/usr/bin', workspace: '/home/u/project', stdoutPath: '/home/u/log.out', stderrPath: '/home/u/log.err' });
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /my app/);
});

test('Windows scheduled task starts at logon and retries failed runs', () => {
  const task = buildWindowsTaskXml({ node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\Users\\u\\bridge.mjs', configPath: 'C:\\Users\\u\\config.json', workspace: 'C:\\Users\\u\\project', userId: 'DOMAIN\\u' });
  assert.match(task, /<LogonTrigger>/);
  assert.match(task, /<RestartOnFailure><Interval>PT1M<\/Interval><Count>999<\/Count>/);
  assert.match(task, /LeastPrivilege/);
  assert.match(task, /nodejs/);
});

test('user service installers use platform launchers without administrator commands', async () => {
  const root = await mkdtemp(join(process.cwd(), '.test-service-'));
  const calls = [];
  const run = (command, args) => { calls.push([command, args]); return { status: 0 }; };
  try {
    const linux = await installUserService({ platform: 'linux', home: root, env: { PATH: '/usr/bin' }, dir: join(root, 'bridge'), node: '/usr/bin/node', script: '/repo/bin.mjs', configPath: '/bridge/config.json', workspace: '/repo', run });
    assert.equal(linux.ok, true);
    assert.deepEqual(calls.map(([command, args]) => [command, args.slice(1)]), [['systemctl', ['daemon-reload']], ['systemctl', ['enable', 'stovo-connector.service']], ['systemctl', ['restart', 'stovo-connector.service']]]);

    calls.length = 0;
    const mac = await installUserService({ platform: 'darwin', home: root, env: { PATH: '/usr/bin' }, dir: join(root, 'bridge-mac'), node: '/usr/bin/node', script: '/repo/bin.mjs', configPath: '/bridge/config.json', workspace: '/repo', uid: 501, run });
    assert.equal(mac.ok, true);
    assert.ok(calls.some(([command]) => command === 'launchctl'));

    calls.length = 0;
    const win = await installUserService({ platform: 'win32', home: root, env: { PATH: 'C:\\Windows', USERDOMAIN: 'DOMAIN', USERNAME: 'u' }, dir: join(root, 'bridge-win'), node: 'C:\\node.exe', script: 'C:\\bridge.mjs', configPath: 'C:\\config.json', workspace: 'C:\\project', run });
    assert.equal(win.ok, true);
    assert.ok(calls.some(([command, args]) => command === 'schtasks.exe' && args[0] === '/Create'));
    assert.equal(calls.some(([command]) => command === 'sudo'), false);
    const taskBytes = await readFile(join(root, 'bridge-win', 'private', 'service-task.xml'));
    assert.deepEqual([...taskBytes.subarray(0, 2)], [0xff, 0xfe]);
    assert.match(taskBytes.subarray(2).toString('utf16le'), /Stovo Local Codex Bridge/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('one setup command writes private files and installs the user service without sudo policy', async (t) => {
  const root = await mkdtemp(join(process.cwd(), '.test-setup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'project');
  await mkdir(workspace);
  const codexConfig = join(root, '.codex', 'config.toml');
  await mkdir(join(root, '.codex'));
  await writeFile(codexConfig, toml);
  const lines = [];
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const name = JSON.parse(init.body).params.name;
    const structuredContent = name === 'stovo_connection_status' ? { state: 'ready', connector: status.connector } : { chats: [{ id: 'chat-1', type: 'group', title: 'Allowed chat' }, { id: 'arch-1', type: 'archive', title: 'Allowed chat' }] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent } }), { headers: { 'Content-Type': 'application/json' } });
  };
  const dir = join(root, 'bridge');
  const result = await runSetup(['--dir', dir], { env: { PATH: '/usr/bin' }, home: root, cwd: workspace, codexConfig, platform: 'linux', fetchImpl, out: (line) => lines.push(line), run: (...args) => { calls.push(args); return { status: 0 }; } });
  const config = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
  assert.equal(config.botUserId, 'bot-1');
  assert.deepEqual(config.chats.map((chat) => chat.id), ['chat-1']);
  assert.equal(config.chats[0].workspace, workspace);
  assert.equal((await stat(config.chats[0].workspace)).isDirectory(), true);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'private', 'mcp-token.json'), 'utf8')), { token: 'tok-123' });
  assert.equal((await stat(join(dir, 'private', 'mcp-token.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'config.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'private'))).mode & 0o777, 0o700);
  assert.equal(lines.some((line) => line.includes('tok-123')), false);
  assert.equal(JSON.stringify(config).includes('tok-123'), false);
  assert.deepEqual(calls.map(([command, args]) => [command, args.slice(1)]), [['systemctl', ['daemon-reload']], ['systemctl', ['enable', 'stovo-connector.service']], ['systemctl', ['restart', 'stovo-connector.service']]]);
  assert.equal(result.serviceOk, true);
  assert.equal(Object.hasOwn(config, 'approvalRequirementsPath'), false);
  assert.match(await readFile(join(root, '.config', 'systemd', 'user', 'stovo-connector.service'), 'utf8'), /Restart=always/);
});

test('setup explains how to finish step 1 when Codex has no Stovo MCP entry', async (t) => {
  const root = await mkdtemp(join(process.cwd(), '.test-no-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.codex'));
  await writeFile(join(root, '.codex', 'config.toml'), 'model = "x"\n');
  await assert.rejects(runSetup(['--dir', join(root, 'b'), '--no-service'], { env: {}, home: root, out: () => {} }), /Configure MCP/);
});
