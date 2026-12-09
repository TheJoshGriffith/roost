'use strict';
// Claude Code's sign-in: its real status, and signing in again from the dashboard.
//
// Status comes from `claude auth status --json`, not from .credentials.json existing:
// a login that has reached its time limit leaves the file behind ("loginEnded"), and
// only the CLI knows whether it still works.
//
// Signing in drives `claude auth login`, which prints a URL and then waits for the code
// claude.ai shows after you sign in. The dashboard shows the URL, you open it on any
// device, and the code you paste is written to the CLI's stdin. One flow at a time.

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const secrets = require('./secrets');

const CLAUDE_BIN = process.env.ROOST_CLAUDE_BIN || '/usr/local/bin/claude';
const HOME = process.env.HOME || '/config/home';
const CREDS = path.join(HOME, '.claude/.credentials.json');
const STATUS_TTL_MS = 60 * 1000;
const FLOW_TTL_MS = 10 * 60 * 1000; // an unfinished sign-in is abandoned after this
const URL_WAIT_MS = 30 * 1000;
const CODE_WAIT_MS = 60 * 1000;
// Warn this long before the login reaches its time limit.
const EXPIRY_WARN_MS = 3 * 24 * 60 * 60 * 1000;
// How a turn fails when the login is gone; such a failure re-checks the status.
const AUTH_ERROR = /failed to authenticate|not logged in|log ?in again|login (has )?expired|reached its time limit|invalid (api key|bearer token)|oauth token (has )?expired|\b401\b/i;

const env = () => ({ ...process.env, ...secrets.env() });
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g, '');
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

// ------------------------------------------------------------------ status
let cache = null; // { at, credsMtime, value }
let pending = null;

function runStatus() {
  return new Promise((resolve) => {
    execFile(CLAUDE_BIN, ['auth', 'status', '--json'], { env: env(), timeout: 20000, maxBuffer: 1 << 20 }, (err, stdout) => {
      let j = null;
      try { j = JSON.parse(String(stdout)); } catch { /* not JSON: an old CLI, or it failed */ }
      resolve({ j, failed: !j && !!err });
    });
  });
}

// { signedIn, method, account, expiresAt, expiringSoon, ended, token, checkedAt }
async function check() {
  const { j, failed } = await runStatus();
  const token = !!env().CLAUDE_CODE_OAUTH_TOKEN;
  if (!j) {
    // The CLI couldn't tell us; fall back to the old guess rather than showing nothing.
    return { signedIn: token || mtime(CREDS) > 0, method: null, account: null, expiresAt: null, expiringSoon: false, ended: false, token, unknown: true, error: failed ? 'claude auth status failed' : null, checkedAt: Date.now() };
  }
  const expiresAt = j.loginExpiresAt || null;
  const left = expiresAt ? new Date(expiresAt) - Date.now() : null;
  return {
    signedIn: !!j.loggedIn,
    method: j.authMethod && j.authMethod !== 'none' ? j.authMethod : null,
    account: j.email || null,
    plan: j.subscriptionType || null,
    expiresAt,
    expiringSoon: !!j.loggedIn && left != null && left < EXPIRY_WARN_MS,
    // A sign-in existed but no longer works (it reached its time limit, or was revoked).
    ended: !j.loggedIn && mtime(CREDS) > 0,
    token,
    checkedAt: Date.now(),
  };
}

// Cached; re-checked when stale, when the credentials file changes, or when forced.
async function status(force = false) {
  const m = mtime(CREDS);
  if (!force && cache && Date.now() - cache.at < STATUS_TTL_MS && cache.credsMtime === m) return cache.value;
  if (!pending) {
    pending = check().then((value) => { cache = { at: Date.now(), credsMtime: m, value }; return value; }).finally(() => { pending = null; });
  }
  return pending;
}

// The last known status without waiting (null before the first check).
const cached = () => (cache ? cache.value : null);
const invalidate = () => { if (cache) cache.at = 0; };
// Called with a failed turn's error: a sign-in failure means the status is stale.
function noteError(text) {
  if (text && AUTH_ERROR.test(String(text))) invalidate();
}

// ------------------------------------------------------------------ signing in
let flow = null; // { id, proc, state, url, output, error, startedAt, timer }

function view(f = flow) {
  if (!f) return { state: 'none' };
  return { id: f.id, state: f.state, url: f.url, error: f.error, account: f.account || null, startedAt: f.startedAt };
}

function endFlow(f, state, error) {
  if (f.state === 'done' || f.state === 'failed' || f.state === 'cancelled') return;
  f.state = state;
  if (error) f.error = error;
  clearTimeout(f.timer);
  if (f.proc && f.proc.exitCode === null && f.proc.signalCode === null) f.proc.kill('SIGTERM');
}

function cancel() {
  if (flow) endFlow(flow, 'cancelled');
  return view();
}

// Starts `claude auth login` and resolves once it has printed the sign-in URL.
// With `resume`, a sign-in already waiting for its code is picked up instead (the page
// was reloaded while you signed in on another tab or device).
function start({ method, resume } = {}) {
  if (resume && flow && flow.state === 'waiting') return Promise.resolve(view(flow));
  if (flow) endFlow(flow, 'cancelled');
  const args = ['auth', 'login'];
  if (method === 'console') args.push('--console');
  else if (method === 'sso') args.push('--sso');
  else args.push('--claudeai');
  // A token in the environment would make the CLI think it's already signed in.
  const e = env();
  delete e.CLAUDE_CODE_OAUTH_TOKEN;
  // Nothing to open a browser with: the CLI then just prints the URL.
  e.BROWSER = '/bin/true';
  const proc = spawn(CLAUDE_BIN, args, { env: e, cwd: HOME, stdio: ['pipe', 'pipe', 'pipe'] });
  const f = { id: Date.now().toString(36), proc, state: 'starting', url: null, output: '', error: null, startedAt: Date.now() };
  flow = f;
  f.timer = setTimeout(() => endFlow(f, 'failed', 'The sign-in took too long and was abandoned. Start again.'), FLOW_TTL_MS);

  return new Promise((resolve) => {
    const urlTimer = setTimeout(() => {
      if (f.state === 'starting') endFlow(f, 'failed', `Claude didn't print a sign-in link.${f.output.trim() ? ' It said: ' + tail(f.output) : ''}`);
      resolve(view(f));
    }, URL_WAIT_MS);
    const onData = (d) => {
      f.output = (f.output + stripAnsi(d)).slice(-8000);
      if (!f.url) {
        const m = f.output.match(/https:\/\/\S+/);
        // Wait for the line to end, so a URL split across reads isn't cut short.
        if (m && /\s/.test(f.output.slice(m.index + m[0].length, m.index + m[0].length + 1))) {
          f.url = m[0];
          if (f.state === 'starting') f.state = 'waiting';
          clearTimeout(urlTimer);
          resolve(view(f));
        }
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.stdin.on('error', () => {}); // EPIPE if it exits before we write
    proc.on('error', (err) => { endFlow(f, 'failed', `Couldn't run claude: ${err.message}`); clearTimeout(urlTimer); resolve(view(f)); });
    proc.on('exit', (code) => {
      clearTimeout(urlTimer);
      clearTimeout(f.timer);
      if (f.state === 'cancelled' || f.state === 'failed') { resolve(view(f)); return; }
      if (code === 0) f.state = 'exited-ok';
      else endFlow(f, 'failed', /invalid|expired|error/i.test(f.output) ? tail(f.output) : `Sign-in failed (claude exited with ${code}).${f.output.trim() ? ' ' + tail(f.output) : ''}`);
      if (f.onExit) f.onExit(code);
      resolve(view(f));
    });
  });
}

// The last lines of the CLI's output, without the prompt and the URL, for error messages.
function tail(out) {
  return out.split('\n').map((l) => l.trim()).filter((l) => l && !/^https:\/\//.test(l) && !/paste code here/i.test(l)).slice(-3).join(' ').slice(0, 400);
}

// Hands the code to the CLI and waits for it to finish. Resolves to the flow's view;
// on success, the status has been re-checked and `account` is filled in.
async function submit(code) {
  const f = flow;
  code = String(code || '').trim();
  if (!f || (f.state !== 'waiting' && f.state !== 'exited-ok')) throw Object.assign(new Error('No sign-in is waiting for a code. Start again.'), { status: 409 });
  if (!code) throw Object.assign(new Error('Paste the code from the sign-in page.'), { status: 400 });
  if (code.length > 2000 || /\s/.test(code)) throw Object.assign(new Error('That doesn’t look like a sign-in code.'), { status: 400 });
  if (f.state === 'waiting') {
    f.state = 'verifying';
    const exited = new Promise((resolve) => { f.onExit = resolve; });
    f.proc.stdin.write(code + '\n');
    const timedOut = await Promise.race([exited.then(() => false), new Promise((r) => setTimeout(() => r(true), CODE_WAIT_MS))]);
    if (timedOut) endFlow(f, 'failed', 'Claude didn’t finish signing in. Start again.');
  }
  if (f.state !== 'exited-ok') return view(f);
  const st = await status(true);
  if (st.signedIn) {
    f.state = 'done';
    f.account = st.account;
  } else {
    endFlow(f, 'failed', `Claude finished, but still isn’t signed in.${f.output.trim() ? ' ' + tail(f.output) : ''}`);
  }
  return view(f);
}

module.exports = { status, cached, invalidate, noteError, start, submit, cancel, flow: () => view(), AUTH_ERROR };
