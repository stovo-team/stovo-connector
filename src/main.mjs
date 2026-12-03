import { chmod, lstat, mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createBridge } from './bridge.mjs';
import { createCodexSession, createJsonRpcPeer } from './codex.mjs';
import { createJournal, isWithin, requirementsAreValid, validateConfig } from './core.mjs';
import { createMcpMessengerClient } from './mcp.mjs';
import { createPoller } from './poller.mjs';

const here = dirname(fileURLToPath(import.meta.url));

export async function startBridge(configPath = process.argv[2] ?? './config.json') {
  const resolvedConfigPath = resolve(configPath);
  const rawConfig = JSON.parse(await readFile(resolvedConfigPath, 'utf8'));
  const policyConfig = validateConfig(rawConfig);
  const mcpConfig = rawConfig.mcp ?? {};
  const configDir = dirname(resolvedConfigPath);
  const tokenPath = resolve(configDir, mcpConfig.tokenFile ?? '');
  const statePath = resolve(configDir, rawConfig.stateFile ?? '');
  const codexHome = resolve(configDir, rawConfig.codexHome ?? '');
  if (!mcpConfig.tokenFile || !rawConfig.stateFile || !rawConfig.codexHome) throw new Error('mcp.tokenFile, stateFile, and isolated codexHome are required');
  if (!mcpConfig.url) throw new Error('mcp.url is required (the Stovo Messenger MCP URL of this agent)');
  if (!isAbsolute(codexHome) || policyConfig.chats.size === 0) throw new Error('Codex home and chat configuration are invalid');
  for (const chat of policyConfig.chats.values()) {
    const workspaceInfo = await stat(chat.workspace).catch(() => null);
    if (!workspaceInfo?.isDirectory()) throw new Error(`configured workspace is not a directory: ${chat.id}`);
    if (isWithin(chat.workspace, codexHome) || isWithin(codexHome, chat.workspace)) throw new Error('isolated codexHome must be outside every configured workspace');
  }
  const requirementsPath = rawConfig.approvalRequirementsPath ?? '';
  if (!isAbsolute(requirementsPath)) throw new Error('approvalRequirementsPath must be the absolute path to Codex managed requirements.toml');
  if (process.platform !== 'win32' && requirementsPath !== '/etc/codex/requirements.toml') throw new Error('Unix approvalRequirementsPath must be /etc/codex/requirements.toml so the app-server loads the same managed policy');
  const requirements = await readFile(requirementsPath, 'utf8').catch(() => '');
  if (!requirementsAreValid(requirements)) {
    throw new Error('managed Codex command approval rules are missing; run "stovo-connector setup" or install requirements.example.toml before starting the bridge');
  }
  const tokenStat = await lstat(tokenPath).catch(() => null);
  if (!tokenStat?.isFile()) throw new Error(`private MCP token file is missing: ${tokenPath}`);
  if (process.platform !== 'win32' && (tokenStat.mode & 0o077) !== 0) throw new Error('MCP token file permissions must be 0600');
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await chmod(codexHome, 0o700);
  const token = JSON.parse(await readFile(tokenPath, 'utf8')).token;
  if (!token) throw new Error('MCP token file must contain a "token" field');

  const allowedChatIds = new Set(policyConfig.chats.keys());
  const messenger = createMcpMessengerClient({ mcpUrl: mcpConfig.url, token, allowedChatIds });
  const status = await messenger.status();
  if (status.state !== 'ready') throw new Error(`Stovo connection is not ready (${status.state}): ${status.nextAction}`);
  if (!status.connector.actorUserId || status.connector.actorUserId !== policyConfig.botUserId) throw new Error('configured botUserId does not match this Stovo connection; rerun "stovo-connector setup"');
  const visibleChats = new Set((await messenger.listChats()).map((chat) => chat.id));
  for (const chatId of allowedChatIds) if (!visibleChats.has(chatId)) throw new Error(`chat ${chatId} is no longer allowed for this Stovo connection; rerun "stovo-connector setup"`);

  const journal = await createJournal(statePath);
  const appServer = spawn(rawConfig.codexCommand ?? 'codex', ['app-server', '--stdio', '-c', 'mcp_servers={}'], {
    cwd: [...policyConfig.chats.values()][0].workspace,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      USER: process.env.USER ?? '',
      TMPDIR: process.env.TMPDIR ?? '/tmp',
      LANG: process.env.LANG ?? 'C.UTF-8',
      CODEX_HOME: codexHome,
      NO_COLOR: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  appServer.stderr.on('data', () => {});
  const rpc = createJsonRpcPeer(appServer);
  const sessions = new Map();
  const codexForChat = (chatId) => {
    if (!policyConfig.chats.has(chatId)) throw new Error('chat is not configured');
    if (!sessions.has(chatId)) sessions.set(chatId, createCodexSession(rpc));
    return sessions.get(chatId);
  };
  const logger = (event, details) => process.stderr.write(`${event} ${JSON.stringify(details)}\n`);
  // The poller owns catch-up, so the bridge only needs to send and edit replies.
  const bridge = createBridge({
    config: policyConfig,
    journal,
    messenger: { send: (chatId, text) => messenger.send(chatId, text), edit: (chatId, messageId, text) => messenger.edit(chatId, messageId, text) },
    codexForChat,
    logger,
  });
  await bridge.start();
  const poller = createPoller({ messenger, bridge, journal, chatIds: allowedChatIds, intervalMs: Number(rawConfig.pollIntervalMs) > 0 ? Number(rawConfig.pollIntervalMs) : 2000, logger });

  const stopping = new Promise((resolveStop) => {
    const stop = async () => {
      poller.stop();
      await bridge.close();
      for (const session of sessions.values()) await session.close();
      resolveStop();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  poller.start();
  process.stderr.write(`Local Stovo Codex Bridge started; listening for ${policyConfig.trigger} in ${allowedChatIds.size} chat(s)\n`);
  await stopping;
}

function safeLog(error) {
  const text = String(error instanceof Error ? error.message : error).replace(/(bearer\s+)[^\s]+/gi, '$1[redacted]').slice(0, 300);
  process.stderr.write(`Bridge operation failed: ${text}\n`);
}

export function printHelp(stream = process.stdout) {
  stream.write(`Stovo Connector - Local Codex bridge for Stovo Messenger\n\nUsage:\n  stovo-connector setup [options]   Configure the bridge from this machine's Codex MCP settings\n  stovo-connector [config-path]     Run the bridge\n\nSetup options:\n  --dir <path>        Bridge directory (default: ~/.stovo-connector)\n  --workspace <path>  Workspace for the allowed chat (only with exactly one chat)\n  --no-service        Do not install or start the user service\n  --no-policy         Do not try to install /etc/codex/requirements.toml\n\nOptions:\n  -h, --help      Show this help message\n  -v, --version   Show version\n\nThe bridge reuses the agent's Stovo Messenger MCP connection; no separate account, token or Insight is required.\n`);
}

export function printVersion(stream = process.stdout) { stream.write('@stovo-team/stovo-connector v0.2.0\n'); }

export async function runCli(argv = process.argv) {
  const arg = argv[2];
  if (arg === '--help' || arg === '-h' || arg === 'help') return printHelp();
  if (arg === '--version' || arg === '-v') return printVersion();
  if (arg === 'setup') {
    const { runSetup } = await import('./setup.mjs');
    return runSetup(argv.slice(3));
  }
  await startBridge(arg ?? join(here, '..', 'config.json'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((error) => { safeLog(error); process.exitCode = 1; });
}
