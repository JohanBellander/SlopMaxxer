// macOS start-at-login: a per-user LaunchAgent that runs `slopmaxxer serve --no-open` at login.
// No privileges: the plist lives in ~/Library/LaunchAgents and launchd runs it as the user.
// Everything that touches the machine (fs, launchctl, the port probe) is injectable for tests.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const LABEL = 'com.github.johanbellander.slopmaxxer';
export const SCRIPT = fileURLToPath(new URL('../bin/slopmaxxer.mjs', import.meta.url));
export const DEFAULT_PORT = 4747;
// Directory overrides the server reads; saved as absolute paths because launchd starts in another directory.
const DIR_VARS = ['SLOPMAXXER_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME'];

export function agentConfig({ env = process.env, home = os.homedir(), cwd = process.cwd(), node = process.execPath, script = SCRIPT } = {}) {
  // launchd's own PATH lacks Homebrew/mise, and Muse usage is read by running `muse` from PATH.
  const vars = { PATH: env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin' };
  for (const k of DIR_VARS) if (env[k]) vars[k] = path.resolve(cwd, env[k]);
  if (env.SLOPMAXXER_LOG) vars.SLOPMAXXER_LOG = env.SLOPMAXXER_LOG;
  const stateDir = vars.SLOPMAXXER_HOME || path.join(home, '.slopmaxxer');
  return {
    label: LABEL,
    plistPath: path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`),
    args: [node, script, 'serve', '--no-open'],
    home,
    env: vars,
    logPath: path.join(stateDir, 'logs', 'launchd.log'),
  };
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const str = (s) => `<string>${xml(s)}</string>`;

export function plist(cfg) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(cfg.label)}
  <key>ProgramArguments</key>
  <array>
${cfg.args.map((a) => `    ${str(a)}`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>WorkingDirectory</key>${str(cfg.home)}
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(cfg.env).map(([k, v]) => `    <key>${xml(k)}</key>${str(v)}`).join('\n')}
  </dict>
  <key>StandardOutPath</key>${str(cfg.logPath)}
  <key>StandardErrorPath</key>${str(cfg.logPath)}
</dict>
</plist>
`;
}

// The program arguments saved in an installed plist, to spot a node or script that has since moved.
export function plistArgs(text) {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] || '';
  const unxml = (s) => s.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
  return [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unxml(m[1]));
}

export const isNpxCache = (script) => /[\\/]_npx[\\/]/.test(script);

function launchctl(args) {
  return execFileSync('/bin/launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function portInUse(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (busy) => { socket.destroy(); resolve(busy); };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function defaults(deps) {
  const uid = deps.uid ?? process.getuid?.();
  return {
    fs: deps.fs || fs,
    run: deps.run || launchctl,
    portInUse: deps.portInUse || portInUse,
    sleep: deps.sleep || sleep,
    target: `gui/${uid}`,
  };
}

function loadedInfo(run, service) {
  let out;
  try { out = run(['print', service]); } catch { return null; }
  const num = (re) => { const m = re.exec(out); return m ? Number(m[1]) : null; };
  return { state: /^\s*state = (.+)$/m.exec(out)?.[1]?.trim() || null, pid: num(/^\s*pid = (\d+)/m), lastExit: num(/^\s*last exit code = (-?\d+)/m) };
}

/**
 * Save the LaunchAgent and start it now. Returns { started, reason?, error? }:
 * - reason 'npx': refused, the npx cache is temporary;
 * - reason 'nogui': saved, but there is no GUI login session to start it in now;
 * - reason 'busy': saved, but another SlopMaxxer (or something) already holds the port, so it starts at next login;
 * - reason 'exited': saved and started, but the server quit right away;
 * - reason 'bootstrap': saved, but launchd would not start it now (it still starts at next login).
 */
export async function enable(cfg, deps = {}) {
  const d = defaults(deps);
  if (isNpxCache(cfg.args[1])) return { started: false, reason: 'npx' };
  const service = `${d.target}/${cfg.label}`;
  const wasLoaded = !!loadedInfo(d.run, service);
  // launchd does not create the log's folder, and won't start the job without it.
  d.fs.mkdirSync(path.dirname(cfg.plistPath), { recursive: true });
  d.fs.mkdirSync(path.dirname(cfg.logPath), { recursive: true });
  d.fs.writeFileSync(cfg.plistPath, plist(cfg), { mode: 0o644 });
  // No GUI login session (e.g. SSH only): nothing to start into; launchd loads the plist at the next login.
  try { d.run(['print', d.target]); } catch { return { started: false, reason: 'nogui' }; }
  if (wasLoaded) await unload(d, service);
  // Checked after our old job is gone, so whatever still holds the port is another SlopMaxxer (or something else).
  if (await d.portInUse(DEFAULT_PORT)) return { started: false, reason: 'busy' };
  let error;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      d.run(['bootstrap', d.target, cfg.plistPath]);
      return await started(d, service);
    } catch (e) {
      error = e;
      await d.sleep(500);
    }
  }
  return { started: false, reason: 'bootstrap', error: String(error?.stderr || error?.message || error).trim() };
}

// bootstrap succeeding only means launchd took the job; give the server a moment and catch an immediate exit.
async function started(d, service) {
  let info;
  for (let i = 0; i < 10; i++) {
    info = loadedInfo(d.run, service);
    if (info?.pid) return { started: true };
    await d.sleep(150);
  }
  return info?.lastExit ? { started: false, reason: 'exited', error: `it exited with code ${info.lastExit}` } : { started: true };
}

// bootout returns before the job is gone (and bootstrapping too early fails), so wait until print no longer finds it.
async function unload(d, service) {
  let error;
  try { d.run(['bootout', service]); } catch (e) { error = e; }
  for (let i = 0; i < 50; i++) {
    if (!loadedInfo(d.run, service)) return null;
    await d.sleep(100);
  }
  return String(error?.stderr || error?.message || 'still loaded').trim();
}

/**
 * Delete the plist (so it never starts at login again) and stop the agent.
 * Returns { removed, stillRunning?, error? }; stillRunning means launchd would not unload it.
 */
export async function disable(cfg, deps = {}) {
  const d = defaults(deps);
  const service = `${d.target}/${cfg.label}`;
  const existed = d.fs.existsSync(cfg.plistPath);
  if (existed) d.fs.rmSync(cfg.plistPath, { force: true });
  const loaded = !!loadedInfo(d.run, service);
  const error = loaded ? await unload(d, service) : null;
  return error ? { removed: existed || loaded, stillRunning: true, error } : { removed: existed || loaded };
}

/** What is installed and running. `broken` lists saved paths that no longer exist. */
export function status(cfg, deps = {}) {
  const d = defaults(deps);
  const installed = d.fs.existsSync(cfg.plistPath);
  const args = installed ? plistArgs(d.fs.readFileSync(cfg.plistPath, 'utf8')) : [];
  const broken = args.slice(0, 2).filter((p) => !d.fs.existsSync(p));
  return { installed, args, broken, loaded: loadedInfo(d.run, `${d.target}/${cfg.label}`), plistPath: cfg.plistPath, logPath: cfg.logPath };
}
