import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agentConfig, plist, plistArgs, enable, disable, status, isNpxCache, LABEL } from '../src/autostart.mjs';

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'slop-autostart-'));
const SERVICE = `gui/501/${LABEL}`;

// A fake launchctl: `loaded` says whether our job is in the GUI domain; scripted failures per verb.
function fakeLaunchctl({ loaded = false, gui = true, fail = {}, staysLoaded = 0 } = {}) {
  const calls = [];
  const st = { loaded, staysLoaded };
  const run = (args) => {
    calls.push(args.join(' '));
    const [verb, target] = args;
    if (fail[verb] > 0) { fail[verb]--; throw Object.assign(new Error(`${verb} failed`), { stderr: `${verb}: Input/output error` }); }
    if (verb === 'print' && target === 'gui/501') { if (!gui) throw new Error('no domain'); return 'gui domain'; }
    if (verb === 'print') {
      if (!st.loaded) throw new Error('Could not find service');
      if (st.staysLoaded > 0 && --st.staysLoaded === 0) st.loaded = false;
      return 'state = running\n\tpid = 4242\n\tlast exit code = 1\n';
    }
    if (verb === 'bootout') { if (!st.staysLoaded) st.loaded = false; return ''; }
    if (verb === 'bootstrap') { st.loaded = true; return ''; }
    return '';
  };
  return { run, calls, st };
}
const deps = (fake, extra = {}) => ({ run: fake.run, uid: 501, sleep: async () => {}, portInUse: async () => false, ...extra });

test('config resolves directory overrides, keeps PATH and drops everything else', () => {
  const cfg = agentConfig({
    env: { PATH: '/opt/homebrew/bin:/usr/bin', SLOPMAXXER_HOME: './state', CODEX_HOME: '/abs/codex', ANTHROPIC_API_KEY: 'sk-secret', PORT: '9999' },
    home: '/Users/me', cwd: '/Users/me/work', node: '/n/node', script: '/s/slopmaxxer.mjs',
  });
  const state = path.resolve('/Users/me/work', 'state');
  assert.deepEqual(cfg.env, { PATH: '/opt/homebrew/bin:/usr/bin', SLOPMAXXER_HOME: state, CODEX_HOME: path.resolve('/abs/codex') });
  assert.deepEqual(cfg.args, ['/n/node', '/s/slopmaxxer.mjs', 'serve', '--no-open']);
  assert.equal(cfg.logPath, path.join(state, 'logs', 'launchd.log'));
  assert.equal(cfg.plistPath, path.join('/Users/me', 'Library', 'LaunchAgents', `${LABEL}.plist`));
});

test('plist escapes values and round-trips its program arguments', () => {
  const cfg = agentConfig({ env: { PATH: '/a&b' }, home: '/Users/me', node: '/x/<node>', script: '/y/"s".mjs' });
  const text = plist(cfg);
  assert.match(text, /<string>\/a&amp;b<\/string>/);
  assert.match(text, /<key>RunAtLoad<\/key><true\/>/);
  assert.doesNotMatch(text, /KeepAlive/);
  assert.match(text, /<key>WorkingDirectory<\/key><string>\/Users\/me<\/string>/);
  assert.deepEqual(plistArgs(text), cfg.args);
});

test('on refuses the temporary npx cache without touching anything', async () => {
  assert.equal(isNpxCache('/Users/me/.npm/_npx/abc/node_modules/slopmaxxer/bin/slopmaxxer.mjs'), true);
  assert.equal(isNpxCache('/opt/homebrew/lib/node_modules/slopmaxxer/bin/slopmaxxer.mjs'), false);
  const home = tmpHome();
  const fake = fakeLaunchctl();
  const cfg = agentConfig({ env: {}, home, script: '/Users/me/.npm/_npx/abc/node_modules/slopmaxxer/bin/slopmaxxer.mjs' });
  assert.deepEqual(await enable(cfg, deps(fake)), { started: false, reason: 'npx' });
  assert.equal(fs.existsSync(cfg.plistPath), false);
  assert.deepEqual(fake.calls, []);
});

test('on from a fresh home creates the log folder before bootstrapping and starts the job', async () => {
  const home = tmpHome();
  const fake = fakeLaunchctl();
  const cfg = agentConfig({ env: { PATH: '/usr/bin' }, home });
  assert.deepEqual(await enable(cfg, deps(fake)), { started: true });
  assert.ok(fs.existsSync(path.dirname(cfg.logPath)), 'launchd needs the log folder to exist');
  assert.deepEqual(plistArgs(fs.readFileSync(cfg.plistPath, 'utf8')), cfg.args);
  assert.deepEqual(fake.calls, [`print ${SERVICE}`, 'print gui/501', `bootstrap gui/501 ${cfg.plistPath}`, `print ${SERVICE}`]);
});

test('on saves but does not start a second server while the port is taken', async () => {
  const home = tmpHome();
  const fake = fakeLaunchctl();
  const cfg = agentConfig({ env: {}, home });
  assert.deepEqual(await enable(cfg, deps(fake, { portInUse: async () => true })), { started: false, reason: 'busy' });
  assert.ok(fs.existsSync(cfg.plistPath));
  assert.ok(!fake.calls.some((c) => c.startsWith('bootstrap')));
});

test('on without a desktop session saves the plist and stops nothing', async () => {
  const home = tmpHome();
  const fake = fakeLaunchctl({ loaded: true, gui: false });
  const cfg = agentConfig({ env: {}, home });
  assert.deepEqual(await enable(cfg, deps(fake)), { started: false, reason: 'nogui' });
  assert.ok(!fake.calls.some((c) => c.startsWith('bootout')));
});

test('re-running on replaces its own job: waits for bootout, retries a failed bootstrap', async () => {
  const home = tmpHome();
  const fake = fakeLaunchctl({ loaded: true, staysLoaded: 3, fail: { bootstrap: 1 } });
  const cfg = agentConfig({ env: {}, home });
  // its own running job holds the port until it is gone, which must not block a re-run
  assert.deepEqual(await enable(cfg, deps(fake, { portInUse: async () => fake.st.loaded })), { started: true });
  const verbs = fake.calls.map((c) => c.split(' ')[0]);
  assert.ok(verbs.indexOf('bootout') < verbs.lastIndexOf('print'), 'polls until the old job is gone');
  assert.equal(verbs.filter((v) => v === 'bootstrap').length, 2);
});

test('on reports a server that quits right after launchd starts it', async () => {
  const home = tmpHome();
  const fake = fakeLaunchctl();
  const run = (args) => (args[0] === 'print' && args[1] !== 'gui/501' && fake.st.loaded ? 'state = not running\n\tlast exit code = 1\n' : fake.run(args));
  const cfg = agentConfig({ env: {}, home });
  assert.deepEqual(await enable(cfg, deps({ run })), { started: false, reason: 'exited', error: 'it exited with code 1' });
});

test('on reports a bootstrap that keeps failing, leaving the plist for the next login', async () => {
  const home = tmpHome();
  const fake = fakeLaunchctl({ fail: { bootstrap: 9 } });
  const cfg = agentConfig({ env: {}, home });
  const r = await enable(cfg, deps(fake));
  assert.equal(r.started, false);
  assert.equal(r.reason, 'bootstrap');
  assert.match(r.error, /Input\/output error/);
  assert.ok(fs.existsSync(cfg.plistPath));
});

test('off stops the job and removes the plist, and is fine when nothing is there', async () => {
  const home = tmpHome();
  const cfg = agentConfig({ env: {}, home });
  const fake = fakeLaunchctl();
  await enable(cfg, deps(fake));
  assert.deepEqual(await disable(cfg, deps(fake)), { removed: true });
  assert.equal(fs.existsSync(cfg.plistPath), false);
  assert.ok(fake.calls.includes(`bootout ${SERVICE}`));
  assert.deepEqual(await disable(cfg, deps(fakeLaunchctl())), { removed: false });
});

test('status reports running state and saved paths that have gone missing', async () => {
  const home = tmpHome();
  const cfg = agentConfig({ env: {}, home, node: path.join(home, 'gone', 'node') });
  const fake = fakeLaunchctl();
  await enable(cfg, deps(fake));
  const s = status(cfg, deps(fake));
  assert.equal(s.installed, true);
  assert.deepEqual(s.loaded, { state: 'running', pid: 4242, lastExit: 1 });
  assert.deepEqual(s.broken, [path.join(home, 'gone', 'node')]);
  assert.equal(status(agentConfig({ env: {}, home: tmpHome() }), deps(fakeLaunchctl())).installed, false);
});

test('CLI lists autostart and rejects unknown actions', () => {
  const cli = fileURLToPath(new URL('../bin/slopmaxxer.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 5000 });
  assert.match(run('--help').stdout, /autostart/);
  for (const args of [['autostart', 'wat'], ['autostart', 'on', '--port', '1']]) {
    const r = run(...args);
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.match(r.stderr, /slopmaxxer --help/);
  }
});

test('on does not start a second server when its old job had exited and something else holds the port', async () => {
  const home = tmpHome();
  const fake = fakeLaunchctl({ loaded: true });
  const cfg = agentConfig({ env: {}, home });
  assert.deepEqual(await enable(cfg, deps(fake, { portInUse: async () => true })), { started: false, reason: 'busy' });
  assert.ok(!fake.calls.some((c) => c.startsWith('bootstrap')));
});

test('off reports a job that is still running after a failed bootout', async () => {
  const home = tmpHome();
  const cfg = agentConfig({ env: {}, home });
  await enable(cfg, deps(fakeLaunchctl()));
  const fake = fakeLaunchctl({ loaded: true, fail: { bootout: 9 } });
  const r = await disable(cfg, deps(fake));
  assert.equal(r.stillRunning, true);
  assert.equal(fs.existsSync(cfg.plistPath), false, 'still removed so it does not come back at login');
});
