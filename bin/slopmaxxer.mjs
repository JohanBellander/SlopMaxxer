#!/usr/bin/env node
// slopmaxxer            → start the local dashboard and open it
// slopmaxxer status     → one-shot terminal overview
// slopmaxxer accounts   → list discovered installs
// slopmaxxer autostart  → macOS: start the dashboard at login (on|off|status)
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { collect } from '../src/collect.mjs';
import { discoverInstalls } from '../src/discover.mjs';
import { buildSlopSnapshot } from '../src/snapshot.mjs';
import { derive, windowSummary, forecastSummary } from '../public/guidance.js';
import { shiftedMock } from '../src/mock.mjs';
import { startServer } from '../src/server.mjs';
import { startTray } from '../src/tray.mjs';
import { log, logFile } from '../src/log.mjs';
import { agentConfig, enable, disable, status as autostartStatus } from '../src/autostart.mjs';

const args = process.argv.slice(2);
const usage = `Usage: slopmaxxer [command] [options]

Commands:
  serve       Open the local dashboard (default)
  status      Print a one-shot terminal summary
  accounts    List discovered Claude Code, Codex and Muse logins
  autostart   macOS: start the dashboard at login: on, off or status (default)

Options:
  --demo            Show sample accounts (serve or status)
  --no-open         Start without opening a browser (serve)
  --no-tray         Start without the tray/menu bar icon (serve, Windows and macOS)
  --port <number>   Require port 1–65535 (default: 4747 or a free port)
  --json            Print JSON (status)
  --provider <name>  Filter status routing: any, claude, codex, muse
  -h, --help        Show help
  -v, --version     Show version

Examples:
  npx slopmaxxer
  npx slopmaxxer --demo
  npx slopmaxxer status --json
  slopmaxxer autostart on      (after npm install -g slopmaxxer)

Log in with Claude Code, Codex or Muse first; existing logins are found automatically.
Keep the terminal open while using the dashboard. Press Ctrl+C to stop.`;
if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
  console.log(usage);
  process.exit(0);
}
if (args.includes('--version') || args.includes('-v')) {
  console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}
function fail(message) {
  console.error(`slopmaxxer: ${message}\nRun slopmaxxer --help for usage.`);
  process.exit(1);
}
let [cmd = 'serve', ...rest] = args;
if (cmd.startsWith('-')) [cmd, rest] = ['serve', args];
const allowed = { serve: ['--demo', '--no-open', '--no-tray', '--port'], status: ['--json', '--demo', '--provider'], accounts: [], autostart: [] };
if (!Object.hasOwn(allowed, cmd)) fail(`Unknown command: ${cmd}`);
const sub = cmd === 'autostart' ? (rest.shift() || 'status') : null;
if (sub && !['on', 'off', 'status'].includes(sub)) fail(`Unknown autostart action: ${sub}. Use on, off or status.`);
for (let i = 0; i < rest.length; i++) {
  if (!allowed[cmd].includes(rest[i])) fail(`Unknown option for ${cmd}: ${rest[i]}`);
  if (rest[i] === '--provider') {
    if (!rest[++i] || rest[i].startsWith('-')) fail('Missing provider value.');
    continue;
  }
  if (rest[i] === '--port' && (!rest[++i] || !/^\d+$/.test(rest[i]))) fail('--port requires a number from 1 to 65535.');
}
const flag = (name) => rest.includes(`--${name}`);
const opt = (name, dflt) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : dflt;
};
const port = Number(opt('port', process.env.PORT || 4747));
if (cmd === 'serve' && (!Number.isInteger(port) || port < 1 || port > 65535)) fail('Port must be a number from 1 to 65535.');

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const startedAt = Date.now();
log.info('process.start', { cmd, args: rest, version: VERSION, node: process.version, platform: `${process.platform} ${process.arch}`, cwd: process.cwd() });
process.on('uncaughtException', (error) => {
  log.error('process.uncaught_exception', { error });
  console.error(error);
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  log.error('process.unhandled_rejection', { error });
  console.error(error);
  process.exit(1);
});
// Log the signal, then die by it as Node would have, so callers still see how we stopped.
const exitFields = () => ({ uptimeSec: Math.round((Date.now() - startedAt) / 1000), rssMb: Math.round(process.memoryUsage().rss / 1048576) });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => {
  log.info('process.signal', { signal: sig, ...exitFields() }); // dying by the signal skips 'exit'
  process.kill(process.pid, sig);
});
process.once('exit', (code) => log.info('process.exit', { code, ...exitFields() }));

const c = process.stdout.isTTY && !process.env.NO_COLOR
  ? { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, yel: (s) => `\x1b[33m${s}\x1b[0m`, grn: (s) => `\x1b[32m${s}\x1b[0m`, mag: (s) => `\x1b[35m${s}\x1b[0m` }
  : Object.fromEntries(['dim', 'bold', 'red', 'yel', 'grn', 'mag'].map((k) => [k, (s) => s]));

// Local clock like the dashboard (`sun 12:00`) plus a rough age; the ISO stamp stays in --json.
const pad = (n) => String(n).padStart(2, '0');
function readingTime(iso, now = Date.now()) {
  const d = new Date(iso);
  const m = Math.max(0, Math.round((now - d) / 60000));
  const ago = m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
  return `${['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}, ${ago}`;
}

async function status() {
  const provider = opt('provider', 'any');
  if (!['any', 'claude', 'codex', 'muse'].includes(provider)) fail('Unsupported provider filter.');
  const snap = flag('demo') ? shiftedMock() : buildSlopSnapshot(await collect(), { persist: false });
  const vm = derive(snap, { provider });
  if (flag('json')) return console.log(JSON.stringify({ ...snap, guidance: vm, nextUp: vm.next?.id || null }, null, 2));
  console.log(c.bold(`\nSlopMaxxer · ${vm.verdict.arrow} ${vm.verdict.word}`));
  console.log(vm.verdict.why);
  for (const a of vm.sorted) {
    console.log(c.bold(`\n${a.label ? `${a.slug} ${a.label}` : a.slug} · ${a.action}${vm.next?.id === a.id ? ' ← next task' : ''}`));
    console.log(`  ${a.reason}`);
    // One forecast line per account when every window would print the same one.
    const forecasts = a.windows.map(forecastSummary);
    const shared = forecasts.length > 1 && forecasts.every((f) => f === forecasts[0]);
    a.windows.forEach((w, i) => {
      console.log(`  ${w.label}: ${windowSummary(w)}`);
      if (!shared) console.log(c.dim(`    ${forecasts[i]}`));
      if (w.outlook?.confidence === 'limited' && w.fresh && !w.expired) console.log(c.dim(`    Weekly demand estimate: ${w.outlook.low}–${w.outlook.high}% at reset, based on ${w.outlook.days} well-observed days. Limited confidence.`));
    });
    if (shared) console.log(c.dim(`  ${forecasts[0]}`));
    if (a.observedAt) console.log(c.dim(`  Last reading: ${readingTime(a.observedAt)}`));
    for (const r of (a.completedWindows || []).slice(0, 3)) console.log(`  Completed ${r.kind}: at least ${r.usedAtLeast}% used; at most ${r.unusedAtMost}% unused (last reading ${r.gapMinutes}m before reset).`);
    if (a.resetCredits != null) console.log(`  Reset credits: ${a.resetCredits}. Not assumed redeemed.`);
    if (a.extraUsage) console.log('  Extra paid usage is separate from included allowance.');
    if (a.note) console.log(c.dim(`  ${a.note}`));
  }
  if (vm.opportunityMinutes) console.log(`\nObserved ${Math.round(vm.opportunityMinutes)}m with an account limited while another reported capacity; not measured work time.`);
  if (!vm.accounts.length) console.log('\nLog in with Claude Code, Codex or Muse first.');
}

async function autostart() {
  if (process.platform !== 'darwin') {
    console.error('slopmaxxer: autostart is macOS-only for now.');
    process.exit(1);
  }
  const cfg = agentConfig();
  if (sub === 'off') {
    const { removed, stillRunning, error } = await disable(cfg);
    if (stillRunning) {
      console.error(`Autostart is removed and will not start at login, but launchd did not stop the running SlopMaxxer: ${error}\nStop it with: launchctl bootout gui/${process.getuid()}/${cfg.label}`);
      process.exit(1);
    }
    return console.log(removed ? 'Autostart is off. SlopMaxxer stopped and will not start at login.' : 'Autostart was already off.');
  }
  if (sub === 'on') {
    const r = await enable(cfg);
    if (r.reason === 'npx') fail('autostart needs an installed copy; npx keeps SlopMaxxer in a temporary cache.\nInstall it once, then turn autostart on:\n  npm install -g slopmaxxer\n  slopmaxxer autostart on');
    if (r.started) {
      console.log(`Autostart is on. SlopMaxxer runs now and at every login: http://127.0.0.1:4747 (or a free port if that one is taken).\nIt uses ${cfg.args[0]}; run \`slopmaxxer autostart on\` again after upgrading Node or SlopMaxxer.\nOutput: ${cfg.logPath}\nTurn it off: slopmaxxer autostart off`);
      return;
    }
    const why = r.reason === 'busy' ? 'Port 4747 is already in use, probably by a SlopMaxxer you started yourself. Stop it and run `slopmaxxer autostart on` again to start it now.'
      : r.reason === 'exited' ? `SlopMaxxer started but quit right away (${r.error}). See ${cfg.logPath}.`
      : r.reason === 'nogui' ? 'There is no desktop login session here (SSH?). Run `slopmaxxer autostart on` again from a desktop session to start it now.'
      : `launchd could not start it now: ${r.error}\nRun \`slopmaxxer autostart on\` again, or check \`slopmaxxer autostart status\`.`;
    console.error(`Autostart is saved and starts SlopMaxxer at your next login, but it is not running now.\n${why}`);
    process.exit(1);
  }
  const s = autostartStatus(cfg);
  if (!s.installed) {
    console.log(s.loaded ? `Autostart plist is missing but launchd still runs it. Run \`slopmaxxer autostart off\`.` : 'Autostart is off. Turn it on: slopmaxxer autostart on');
    return;
  }
  console.log(`Autostart is on: ${s.plistPath}`);
  console.log(s.loaded ? `  ${s.loaded.pid ? `running, pid ${s.loaded.pid}` : `not running (${s.loaded.state || 'unknown'})`}${s.loaded.lastExit ? `, last exit code ${s.loaded.lastExit}` : ''}` : '  not loaded now; starts at next login');
  console.log(`  output: ${s.logPath}`);
  if (s.broken.length) {
    console.error(`  missing: ${s.broken.join(', ')}. It cannot start. Run \`slopmaxxer autostart on\` again.`);
    process.exit(1);
  }
}

function openBrowser(url) {
  const [bin, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(bin, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', (error) => {
    log.warn('browser.open_failed', { error });
    console.error(`Could not open a browser. Open ${url} manually.`);
  });
  child.unref();
}

switch (cmd) {
  case 'status':
    await status();
    break;
  case 'autostart':
    await autostart();
    break;
  case 'accounts':
    for (const i of discoverInstalls()) console.log(`${i.provider.padEnd(7)} ${i.dir}`);
    break;
  case 'serve':
    startServer({
      port,
      fallbackPort: !rest.includes('--port') && !process.env.PORT,
      demo: flag('demo'),
      onReady: (url) => {
        const link = process.stdout.isTTY
          ? `\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\`
          : url;
        console.log(`\nSlopMaxxer is ready\n\n  ${link}\n\nOpen the link in your browser (${process.platform === 'darwin' ? 'Cmd+click' : 'Ctrl+click in Windows Terminal'}).\nKeep this terminal open. Press Ctrl+C to stop.\n`);
        if (log.enabled) console.log(c.dim(`Diagnostic log: ${logFile()}\n`));
        if (!flag('no-open')) openBrowser(url);
        if (!flag('no-tray') && startTray({ url })) {
          console.log(process.platform === 'darwin'
            ? 'Menu bar item is on, top-right. Click it for allowances and the dashboard.'
            : 'Tray icon is on, bottom-right. Click it for allowances, double-click it for the dashboard.');
        }
      },
      onError: (error) => fail(error.code === 'EADDRINUSE'
        ? `Port ${port} is already in use. Choose another port, for example:\n  npx slopmaxxer@latest --port ${port === 65535 ? 4747 : port + 1}\n`
        : `Could not start the dashboard: ${error.message}`),
    });
    break;
  default:
    console.log('usage: slopmaxxer [serve [--port 4747] [--no-open] [--demo] | status [--json] | accounts]');
}
