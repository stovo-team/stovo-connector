import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWithin, requirementsAreValid } from './core.mjs';
import { createMcpMessengerClient } from './mcp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const POLICY_PATH = '/etc/codex/requirements.toml';
const SERVER_NAME = 'stovo-messenger';

export function parseSetupArgs(argv) {
  const options = { dir: null, workspace: null, service: true, policy: true };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--no-service') options.service = false;
    else if (arg === '--no-policy') options.policy = false;
    else if (arg === '--dir' || arg === '--workspace') {
      const value = argv[++index];
      if (!value) throw new Error(`${arg} requires a path`);
      options[arg.slice(2)] = value;
    } else throw new Error(`unknown setup option: ${arg}`);
  }
  return options;
}

export function codexConfigPath(env = process.env, home = homedir()) {
  return join(env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, '.codex'), 'config.toml');
}

// Minimal TOML reader for the two tables Stovo's setup prompt writes.
export function readStovoMcpEntry(toml, name = SERVER_NAME) {
  const sections = new Map();
  let current = null;
  for (const line of String(toml).split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/);
    if (header) { current = header[1].replace(/["'\s]/g, ''); sections.set(current, sections.get(current) ?? {}); continue; }
    const pair = current && line.match(/^\s*("?)([A-Za-z0-9_-]+)\1\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
    if (pair) sections.get(current)[pair[2]] = parseString(pair[3]);
  }
  const server = sections.get(`mcp_servers.${name}`);
  const headers = sections.get(`mcp_servers.${name}.http_headers`);
  const url = server?.url;
  const authorization = headers?.Authorization ?? headers?.authorization;
  const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  return url && token ? { url, token } : null;
}

function parseString(value) {
  if (value.startsWith("'")) return value.slice(1, -1);
  try { return JSON.parse(value); } catch { return value.slice(1, -1); }
}

export function buildBridgeConfig({ mcpUrl, status, chats, dir, workspaceOverride = null, existing = null }) {
  const connector = status.connector ?? {};
  if (!connector.actorUserId || !connector.alias || !connector.createdBy) throw new Error('This Stovo server is too old for automatic bridge setup; update Stovo Messenger and retry');
  if (chats.length === 0) throw new Error('No chats are allowed for this agent. In Stovo, open Connected Agents -> Configure and choose at least one chat');
  if (workspaceOverride && chats.length !== 1) throw new Error('--workspace can only be used when the agent has exactly one allowed chat');
  const previous = new Map((existing?.chats ?? []).map((chat) => [chat.id, chat.workspace]));
  const entries = chats.map((chat) => ({
    id: chat.id,
    workspace: workspaceOverride ?? previous.get(chat.id) ?? (chats.length === 1 ? join(dir, 'workspace') : join(dir, 'workspaces', chat.id)),
    approverIds: [connector.createdBy],
  }));
  const codexHome = join(dir, 'private', 'codex-home');
  for (const entry of entries) {
    if (!isAbsolute(entry.workspace)) throw new Error('workspace must be an absolute path');
    if (isWithin(entry.workspace, codexHome) || isWithin(codexHome, entry.workspace)) throw new Error('workspace must not contain or be inside the bridge private directory');
  }
  const trigger = connector.alias.startsWith('@') ? connector.alias : `@${connector.alias}`;
  return {
    mcp: { url: mcpUrl, tokenFile: './private/mcp-token.json' },
    botUserId: connector.actorUserId,
    trigger,
    chats: entries,
    stateFile: './private/state.json',
    codexHome: './private/codex-home',
    approvalRequirementsPath: POLICY_PATH,
    codexCommand: existing?.codexCommand ?? 'codex',
  };
}

export function buildSystemdUnit({ node, script, configPath }) {
  const quote = (value) => `"${String(value).replace(/(["\\])/g, '\\$1')}"`;
  return `[Unit]\nDescription=Stovo Local Codex Bridge\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nExecStart=${quote(node)} ${quote(script)} ${quote(configPath)}\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
}

async function writePrivateFile(file, contents) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, file);
}

export async function runSetup(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const out = deps.out ?? ((line) => process.stdout.write(`${line}\n`));
  const run = deps.run ?? ((command, args, options) => spawnSync(command, args, { stdio: 'inherit', ...options }));
  const home = deps.home ?? homedir();
  const options = parseSetupArgs(argv);
  const dir = resolve(options.dir ?? join(home, '.stovo-connector'));
  const configFile = deps.codexConfig ?? codexConfigPath(env, home);

  const toml = await readFile(configFile, 'utf8').catch(() => '');
  const entry = readStovoMcpEntry(toml);
  if (!entry) throw new Error(`No "${SERVER_NAME}" MCP server with an Authorization header was found in ${configFile}. Complete step 1 (Configure MCP) in Stovo first.`);

  const client = createMcpMessengerClient({ mcpUrl: entry.url, token: entry.token, fetchImpl: deps.fetchImpl });
  const status = await client.status();
  if (status.state !== 'ready') throw new Error(`Stovo connection is not ready (${status.state}): ${status.nextAction}`);
  // Archive chats are storage views, not conversations the agent can be mentioned in.
  const chats = (await client.listChats()).filter((chat) => chat.type !== 'archive');

  const existing = await readFile(join(dir, 'config.json'), 'utf8').then(JSON.parse).catch(() => null);
  const config = buildBridgeConfig({ mcpUrl: entry.url, status, chats, dir, workspaceOverride: options.workspace ? resolve(options.workspace) : null, existing });
  for (const chat of config.chats) {
    if (options.workspace || !(await stat(chat.workspace).catch(() => null))) await mkdir(chat.workspace, { recursive: true });
    if (!(await stat(chat.workspace)).isDirectory()) throw new Error(`workspace is not a directory: ${chat.workspace}`);
  }
  await mkdir(join(dir, 'private'), { recursive: true, mode: 0o700 });
  await chmod(join(dir, 'private'), 0o700);
  await writePrivateFile(join(dir, 'private', 'mcp-token.json'), `${JSON.stringify({ token: entry.token })}\n`);
  const configPath = join(dir, 'config.json');
  await writePrivateFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  out(`Configured ${config.trigger} for ${config.chats.length} chat(s) in ${dir}`);
  for (const chat of config.chats) out(`  chat ${chat.id}: workspace ${chat.workspace}`);

  let policyOk = requirementsAreValid(await readFile(POLICY_PATH, 'utf8').catch(() => ''));
  const policySource = resolve(here, '..', 'requirements.example.toml');
  const policyCommand = `sudo install -D -m 644 ${policySource} ${POLICY_PATH}`;
  if (!policyOk && options.policy) {
    out(`Codex needs a managed approval policy at ${POLICY_PATH} (one-time, requires administrator rights).`);
    out(`Running: ${policyCommand}`);
    const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const result = asRoot ? run('install', ['-D', '-m', '644', policySource, POLICY_PATH]) : run('sudo', ['install', '-D', '-m', '644', policySource, POLICY_PATH]);
    policyOk = result?.status === 0 && requirementsAreValid(await readFile(POLICY_PATH, 'utf8').catch(() => ''));
  }
  if (!policyOk) out(`Approval policy is not installed. Run once: ${policyCommand}`);

  const start = `node ${resolve(here, '..', 'bin', 'stovo-connector.mjs')} ${configPath}`;
  let serviceOk = false;
  if (options.service && process.platform === 'linux' && policyOk) {
    const unitDir = join(env.XDG_CONFIG_HOME ? resolve(env.XDG_CONFIG_HOME) : join(home, '.config'), 'systemd', 'user');
    await mkdir(unitDir, { recursive: true });
    await writeFile(join(unitDir, 'stovo-connector.service'), buildSystemdUnit({ node: process.execPath, script: resolve(here, '..', 'bin', 'stovo-connector.mjs'), configPath }));
    const steps = [['daemon-reload'], ['enable', 'stovo-connector.service'], ['restart', 'stovo-connector.service']];
    serviceOk = steps.every((args) => run('systemctl', ['--user', ...args])?.status === 0);
    if (!serviceOk) out('Could not start the systemd user service.');
  }
  if (serviceOk) {
    out('Bridge service installed and started (restarts on failure and at login). Logs: journalctl --user -u stovo-connector -f');
    out(`Send a message starting with ${config.trigger} in an allowed chat to test it.`);
  } else if (policyOk) out(`Start the bridge manually: ${start}`);
  else out(`After installing the policy, start the bridge: ${start}`);
  return { configPath, policyOk, serviceOk, config };
}
