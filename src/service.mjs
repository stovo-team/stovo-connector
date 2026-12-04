import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SERVICE_NAME = 'stovo-connector';
export const SERVICE_LABEL = 'cc.stovo.local-codex-bridge';
export const WINDOWS_TASK_NAME = 'Stovo Local Codex Bridge';

const systemdQuote = (value) => `"${String(value).replace(/(["\\])/g, '\\$1')}"`;
const xmlEscape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

export function buildSystemdUnit({ node, script, configPath, path = process.env.PATH ?? '' }) {
  return `[Unit]\nDescription=Stovo Local Codex Bridge\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nEnvironment=PATH=${systemdQuote(path)}\nExecStart=${systemdQuote(node)} ${systemdQuote(script)} ${systemdQuote(configPath)}\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
}

export function buildLaunchAgentPlist({ node, script, configPath, home, path = process.env.PATH ?? '', workspace, stdoutPath, stderrPath }) {
  const string = (value) => `<string>${xmlEscape(value)}</string>`;
  const args = [node, script, configPath].map(string).join('\n      ');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>${string(SERVICE_LABEL)}\n  <key>ProgramArguments</key>\n  <array>\n      ${args}\n  </array>\n  <key>WorkingDirectory</key>${string(workspace)}\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>HOME</key>${string(home)}\n    <key>PATH</key>${string(path)}\n  </dict>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>5</integer>\n  <key>StandardOutPath</key>${string(stdoutPath)}\n  <key>StandardErrorPath</key>${string(stderrPath)}\n</dict>\n</plist>\n`;
}

export function quoteWindowsArgument(value) {
  const input = String(value);
  if (input && !/[\s"]/.test(input)) return input;
  let result = '"';
  let slashes = 0;
  for (const character of input) {
    if (character === '\\') { slashes++; continue; }
    if (character === '"') result += '\\'.repeat(slashes * 2 + 1) + '"';
    else result += '\\'.repeat(slashes) + character;
    slashes = 0;
  }
  return `${result}${'\\'.repeat(slashes * 2)}"`;
}

export function buildWindowsTaskXml({ node, script, configPath, workspace, userId }) {
  const argumentsValue = [script, configPath].map(quoteWindowsArgument).join(' ');
  return `<?xml version="1.0" encoding="UTF-16"?>\n<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\n  <RegistrationInfo><Author>Stovo</Author><Description>Stovo Local Codex Bridge</Description></RegistrationInfo>\n  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>\n  <Principals><Principal id="Author"><UserId>${xmlEscape(userId)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>\n  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure><StartWhenAvailable>true</StartWhenAvailable><Enabled>true</Enabled></Settings>\n  <Actions Context="Author"><Exec><Command>${xmlEscape(node)}</Command><Arguments>${xmlEscape(argumentsValue)}</Arguments><WorkingDirectory>${xmlEscape(workspace)}</WorkingDirectory></Exec></Actions>\n</Task>\n`;
}

export async function installUserService({ platform = process.platform, home, env = process.env, dir, node, script, configPath, workspace, userId, uid = process.getuid?.(), run }) {
  const privateDir = join(dir, 'private');
  await mkdir(privateDir, { recursive: true, mode: 0o700 });
  if (platform === 'linux') {
    const unitDir = join(env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(home, '.config'), 'systemd', 'user');
    await mkdir(unitDir, { recursive: true });
    await writeFile(join(unitDir, SERVICE_NAME + '.service'), buildSystemdUnit({ node, script, configPath, path: env.PATH ?? '' }));
    for (const args of [['daemon-reload'], ['enable', `${SERVICE_NAME}.service`], ['restart', `${SERVICE_NAME}.service`]]) {
      if (run('systemctl', ['--user', ...args])?.status !== 0) return { ok: false, message: 'Could not enable the systemd user service.' };
    }
    return { ok: true, message: 'Bridge service installed and started. Logs: journalctl --user -u ' + SERVICE_NAME + ' -f' };
  }

  if (platform === 'darwin') {
    if (!Number.isInteger(uid)) return { ok: false, message: 'Could not identify the current macOS user for LaunchAgent installation.' };
    const agentDir = join(home, 'Library', 'LaunchAgents');
    const agentPath = join(agentDir, SERVICE_LABEL + '.plist');
    await mkdir(agentDir, { recursive: true });
    await writeFile(agentPath, buildLaunchAgentPlist({
      node, script, configPath, home, path: env.PATH ?? '', workspace,
      stdoutPath: join(privateDir, 'service.stdout.log'), stderrPath: join(privateDir, 'service.stderr.log'),
    }), { mode: 0o600 });
    const domain = `gui/${uid}`;
    run('launchctl', ['bootout', `${domain}/${SERVICE_LABEL}`]);
    if (run('launchctl', ['enable', `${domain}/${SERVICE_LABEL}`])?.status !== 0
      || run('launchctl', ['bootstrap', domain, agentPath])?.status !== 0
      || run('launchctl', ['kickstart', '-k', `${domain}/${SERVICE_LABEL}`])?.status !== 0) {
      return { ok: false, message: `Could not start LaunchAgent ${SERVICE_LABEL}.` };
    }
    return { ok: true, message: `Bridge LaunchAgent installed and started. Logs: ${join(privateDir, 'service.stderr.log')}` };
  }

  if (platform === 'win32') {
    const effectiveUser = userId ?? (env.USERDOMAIN && env.USERNAME ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME ?? env.USER);
    if (!effectiveUser) return { ok: false, message: 'Could not identify the current Windows user for Task Scheduler installation.' };
    const taskFile = join(privateDir, 'service-task.xml');
    const xml = buildWindowsTaskXml({ node, script, configPath, workspace, userId: effectiveUser });
    await writeFile(taskFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]), { mode: 0o600 });
    run('schtasks.exe', ['/End', '/TN', WINDOWS_TASK_NAME]);
    if (run('schtasks.exe', ['/Create', '/TN', WINDOWS_TASK_NAME, '/XML', taskFile, '/F'])?.status !== 0
      || run('schtasks.exe', ['/Run', '/TN', WINDOWS_TASK_NAME])?.status !== 0) {
      return { ok: false, message: `Could not install or start the ${WINDOWS_TASK_NAME} scheduled task.` };
    }
    return { ok: true, message: `Bridge scheduled task installed and started for ${effectiveUser}.` };
  }

  return { ok: false, message: `Automatic user service installation is not supported on ${platform}.` };
}
