import { lstat, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createBridge } from './bridge.mjs';
import { createCodexSession, createJsonRpcPeer } from './codex.mjs';
import { createJournal, isWithin, validateConfig } from './core.mjs';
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
  if (!mcpConfig.tokenFile || !rawConfig.stateFile || !rawConfig.codexHome) throw new Error('mcp.tokenFile, stateFile, and codexHome are required');
  if (!mcpConfig.url) throw new Error('mcp.url is required (the Stovo Messenger MCP URL of this agent)');
  if (!isAbsolute(codexHome) || policyConfig.chats.size === 0) throw new Error('Codex home and chat configuration are invalid');
  for (const chat of policyConfig.chats.values()) {
    const workspaceInfo = await stat(chat.workspace).catch(() => null);
    if (!workspaceInfo?.isDirectory()) throw new Error(`configured workspace is not a directory: ${chat.id}`);
    if (isWithin(chat.workspace, codexHome) || isWithin(codexHome, chat.workspace)) throw new Error('Codex home must be outside every configured workspace');
  }
  const tokenStat = await lstat(tokenPath).catch(() => null);
  if (!tokenStat?.isFile()) throw new Error(`private MCP token file is missing: ${tokenPath}`);
  if (process.platform !== 'win32' && (tokenStat.mode & 0o077) !== 0) throw new Error('MCP token file permissions must be 0600');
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
  const logger = (event, details) => process.stderr.write(`${event} ${JSON.stringify(details)}\n`);
  let shuttingDown = false;
  let restartScheduled = false;
  const failService = (event, details) => {
    logger(event, details);
    if (shuttingDown || restartScheduled) return;
    restartScheduled = true;
    process.exitCode = 1;
    process.kill(process.pid, 'SIGTERM');
  };
  const appServer = spawn(rawConfig.codexCommand ?? 'codex', ['app-server', '--stdio', '-c', 'mcp_servers={}'], {
    cwd: [...policyConfig.chats.values()][0].workspace,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? process.env.USERPROFILE ?? '',
      USER: process.env.USER ?? process.env.USERNAME ?? '',
      TMPDIR: process.env.TMPDIR ?? process.env.TEMP ?? process.env.TMP ?? '/tmp',
      LANG: process.env.LANG ?? '',
      CODEX_HOME: codexHome,
      NO_COLOR: '1',
      ...(process.platform === 'win32' ? {
        USERPROFILE: process.env.USERPROFILE ?? '',
        SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot ?? '',
        APPDATA: process.env.APPDATA ?? '',
        LOCALAPPDATA: process.env.LOCALAPPDATA ?? '',
        TEMP: process.env.TEMP ?? '',
        TMP: process.env.TMP ?? '',
        COMSPEC: process.env.COMSPEC ?? process.env.ComSpec ?? '',
      } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });
  const appServerExited = new Promise((resolveExit) => appServer.once('exit', (code, signal) => resolveExit({ code, signal })));
  appServer.stderr.setEncoding('utf8');
  appServer.stderr.on('data', (chunk) => {
    const message = chunk.trim()
      .replace(/(bearer\s+)\S+/gi, '$1[redacted]')
      .replace(/((?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*)\S+/gi, '$1[redacted]');
    if (message) logger('codex-app-server-stderr', { message: message.slice(0, 2000) });
  });
  appServer.on('error', (error) => failService('codex-app-server-spawn-failed', { code: error.code, message: error.message }));
  appServer.on('exit', (code, signal) => {
    if (!shuttingDown) failService('codex-app-server-exited', { code, signal });
  });
  const rpc = createJsonRpcPeer(appServer);
  const sessions = new Map();
  const codexForChat = (chatId) => {
    if (!policyConfig.chats.has(chatId)) throw new Error('chat is not configured');
    if (!sessions.has(chatId)) sessions.set(chatId, createCodexSession(rpc));
    return sessions.get(chatId);
  };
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
      shuttingDown = true;
      poller.stop();
      await bridge.close();
      for (const session of sessions.values()) await session.close();
      if (appServer.exitCode === null && appServer.signalCode === null) appServer.kill('SIGTERM');
      await Promise.race([appServerExited, new Promise((resolveExit) => setTimeout(resolveExit, 2000))]);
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
  stream.write(`Stovo Connector - Local Codex bridge for Stovo Messenger\n\nUsage:\n  stovo-connector setup [options]   Configure the bridge and install its user service\n  stovo-connector [config-path]     Run the bridge\n\nSetup options:\n  --dir <path>        Bridge directory (default: ~/.stovo-connector)\n  --workspace <path>  Workspace for the allowed chat (only with exactly one chat)\n  --no-service        Configure without installing a service\n\nOptions:\n  -h, --help      Show this help message\n  -v, --version   Show version\n\nThe bridge reuses the agent's Stovo Messenger MCP connection; no separate account, token or Insight is required.\n`);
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
