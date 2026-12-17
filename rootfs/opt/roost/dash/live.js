'use strict';
// Live chats: roost's own chat interface drives Claude Code (through the Agent SDK,
// using the installed `claude` and its login) and Codex (through `codex app-server`).
// Both are translated into one small event model that the browser renders:
//
//   status      { status }                      idle | starting | thinking | responding | tool | waiting | error | closed
//   session     { key, id, model, runningModel, mode } a new chat got its real id
//   settings    { model, runningModel, mode }   an active setting changed
//   user        { text, attachments }        attachments: [{ id, name, size, type, image, url }]
//   delta       { text }                        streaming assistant text
//   text        { text }                        a finished assistant text block
//   reasoning   { text }                        thinking / reasoning summary (may be empty)
//   tool        { id, name, input }             a tool call started
//   tool-output { id, text }                    streaming tool output (Codex commands)
//   tool-result { id, ok, text, patch, diff, exitCode }
//   permission  { id, name, input, title, description, always }   waiting for approval
//   permission-resolved { id, decision }
//   result      { ok, durationMs, cost, tokens:{input, output, cached}, models, error }
//   notice      { text, level }
//
// Every event gets a sequence number so a reconnecting browser can catch up.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');
const chats = require('./chats');
const secrets = require('./secrets');
const uploads = require('./uploads');
const claudeAuth = require('./claude-auth');
const { Board } = require('./board');

// Secrets are read at the start of each agent process, so edits apply to new chats.
const agentEnv = () => ({ ...process.env, ...secrets.env() });

const CLAUDE_BIN = process.env.ROOST_CLAUDE_BIN || '/usr/local/bin/claude';
const CODEX_BIN = process.env.ROOST_CODEX_BIN || 'codex';
const MAX_EVENTS = 3000;
const IDLE_CLOSE_MS = 45 * 60 * 1000;
// A chat with background work running (a build, a waiter, a dev server) stays open,
// since closing it kills that work, but not forever: a waiter that never returns
// would otherwise pin the agent's process indefinitely.
const BG_CLOSE_MS = 12 * 60 * 60 * 1000;
const TEXT_LIMIT = 20000;

// ------------------------------------------------------------------ remembered chat settings
// Each chat's permission mode and model survive reloads, restarts and idle closes,
// and new chats start with the ones you last picked for that tool (never a risky mode).
//   chat-settings.json: { chats: { "<tool>:<id>": { mode, model, usage } }, last: { <tool>: { mode, model } } }
// A model of '' means "the tool's default"; a missing one means "not picked".
const SETTINGS_FILE = process.env.ROOST_CHAT_SETTINGS || path.join(process.env.HOME || '/config/home', '.config/roost/chat-settings.json');
const VALID_MODES = {
  claude: new Set(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']),
  codex: new Set(['ask', 'auto', 'full-access']),
};
const BUILTIN_MODE = { claude: 'default', codex: 'ask' };
const NO_CARRY = new Set(['bypassPermissions', 'full-access', 'plan']); // never a new chat's default
const CODEX_POLICY_MODE = { untrusted: 'ask', 'on-request': 'auto', never: 'full-access' };
const validMode = (tool, mode) => !!(VALID_MODES[tool] && VALID_MODES[tool].has(mode));
const validModel = (model) => typeof model === 'string' && model.length <= 120 && /^[\w.:\-\[\]/]*$/.test(model);
// The Claude picker offers Claude Code's aliases (opus, fable, ...); a full id saved by
// an older roost (claude-haiku-5-5) is shown and kept as the alias that runs it, so the
// picker says what the chat really runs instead of "Default".
// A bare alias (fable) the list offers under another value (claude-fable-5-2[1m]) is
// shown as that value too; otherwise the picker can't find it and shows "Default".
const pickerModel = (tool, model) => {
  if (tool !== 'claude' || typeof model !== 'string' || !model) return model;
  const rows = (claudeModels.list || []).filter((r) => !r.overflow && r.value !== 'default');
  if (rows.some((r) => r.value === model)) return model;
  const family = /^(opus|sonnet|haiku|fable)$/.test(model) && model;
  if (family) {
    const row = rows.find((r) => new RegExp(`^claude-${family}-`).test(r.resolvedModel || ''));
    return row ? row.value : model;
  }
  if (!/^claude-/.test(model)) return model;
  // claude-fable-5-2[1m] (a 1M-context pick from a list offered while signed out) too.
  const id = model.replace(/\[1m\]$/, '');
  const row = rows.find((r) => r.resolvedModel === id);
  if (row) return row.value;
  const m = !claudeModels.list && model.match(/^claude-(opus|sonnet|haiku|fable)-/);
  return m ? m[1] : model;
};
let settingsStore = null;
function settingsData() {
  if (!settingsStore) {
    try { settingsStore = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch {}
    if (!settingsStore || typeof settingsStore !== 'object') settingsStore = {};
    settingsStore.chats = settingsStore.chats || {};
    settingsStore.last = settingsStore.last || {};
  }
  return settingsStore;
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    const tmp = SETTINGS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settingsStore, null, 2));
    fs.renameSync(tmp, SETTINGS_FILE);
  } catch (e) { console.error('roost: could not save chat settings:', e.message); }
}
// What a chat should open with: its own saved settings, or (new chats) the last picks.
function savedSettings(tool, key) {
  const d = settingsData();
  const isNew = !key || /:new-/.test(key);
  const v = (isNew ? d.last[tool] : d.chats[key]) || {};
  return { mode: validMode(tool, v.mode) ? v.mode : null, model: validModel(v.model) ? pickerModel(tool, v.model) : null };
}
// `patch` is { mode } and/or { model }. Saved for the chat (once it has an id), and
// also as the tool's default for new chats when `asDefault` (an explicit pick).
function rememberSettings(tool, id, patch, asDefault) {
  const clean = {};
  if (validMode(tool, patch.mode)) clean.mode = patch.mode;
  if (validModel(patch.model)) clean.model = pickerModel(tool, patch.model);
  if (!Object.keys(clean).length) return;
  const d = settingsData();
  let changed = false;
  const merge = (group, key, vals) => {
    const cur = d[group][key] || {};
    for (const [k, v] of Object.entries(vals)) if (cur[k] !== v) { cur[k] = v; changed = true; }
    d[group][key] = cur;
  };
  if (id) merge('chats', `${tool}:${id}`, clean);
  if (asDefault) {
    const carry = { ...clean };
    if (NO_CARRY.has(carry.mode)) delete carry.mode;
    if (Object.keys(carry).length) merge('last', tool, carry);
  }
  if (changed) saveSettings();
}
// Claude's modelUsage and total_cost_usd are session-cumulative, including after a
// resume. Keep the last totals beside the chat settings so a later process can turn
// them back into per-turn deltas instead of charging the whole session again.
function savedUsage(tool, id) {
  if (!id) return null;
  const v = settingsData().chats[`${tool}:${id}`];
  return v && v.usage && typeof v.usage === 'object' ? v.usage : null;
}
function rememberUsage(tool, id, usage) {
  if (!id || !usage) return;
  const d = settingsData();
  const key = `${tool}:${id}`;
  const cur = d.chats[key] || {};
  cur.usage = usage;
  d.chats[key] = cur;
  saveSettings();
}
const chatDefaults = () => Object.fromEntries(['claude', 'codex'].map((t) => {
  const v = savedSettings(t);
  return [t, { mode: v.mode || BUILTIN_MODE[t], model: v.model }];
}));

const BUSY_STATUS = new Set(['starting', 'thinking', 'responding', 'tool', 'waiting']);
const sessions = new Map(); // key -> LiveSession (a session may be registered under several keys)
const watchers = new Map(); // key -> Set<res> (SSE connections)

const clip = (s, n = TEXT_LIMIT) => {
  s = s == null ? '' : String(s);
  return s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s;
};

function toText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && (c.text || (c.type === 'image' ? '[image]' : ''))) || '').join('\n');
  if (typeof content === 'object') return content.text || JSON.stringify(content);
  return String(content);
}

const tokenShape = (v = {}) => ({
  input: (v.inputTokens || 0) + (v.cacheCreationInputTokens || 0),
  cached: v.cacheReadInputTokens || 0,
  output: v.outputTokens || 0,
});
const turnTokens = (v) => v ? ({
  input: (v.input_tokens || 0) + (v.cache_creation_input_tokens || 0),
  cached: v.cache_read_input_tokens || 0,
  output: v.output_tokens || 0,
}) : null;
const minusTokens = (cur, prev) => cur && prev ? Object.fromEntries(['input', 'cached', 'output'].map((k) => [k, Math.max(0, (cur[k] || 0) - (prev[k] || 0))])) : cur;

function cumulativeClaudeUsage(m) {
  const raw = m.modelUsage || m.model_usage;
  const models = {};
  const tokens = { input: 0, cached: 0, output: 0 };
  if (raw && typeof raw === 'object') for (const [name, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object') continue;
    const t = tokenShape(v);
    const model = v.canonicalModel || name;
    const row = models[model] || { input: 0, cached: 0, output: 0, cost: 0 };
    for (const k of ['input', 'cached', 'output']) { row[k] += t[k]; tokens[k] += t[k]; }
    row.cost += Number(v.costUSD) || 0;
    models[model] = row;
  }
  return {
    tokens: Object.keys(models).length ? tokens : null,
    cost: Number.isFinite(m.total_cost_usd) ? m.total_cost_usd : null,
    models: Object.keys(models).length ? models : null,
  };
}

function claudeUsageDelta(m, previous, resumed) {
  const current = cumulativeClaudeUsage(m);
  let tokens = null, cost = null, models = null;
  if (current.tokens) {
    if (previous && previous.tokens) {
      const reset = ['input', 'cached', 'output'].some((k) => (current.tokens[k] || 0) < (previous.tokens[k] || 0))
        || (current.cost != null && previous.cost != null && current.cost < previous.cost);
      if (reset) {
        tokens = current.tokens; cost = current.cost; models = current.models;
      } else {
        tokens = minusTokens(current.tokens, previous.tokens);
        models = {};
        for (const [name, row] of Object.entries(current.models || {})) {
          const old = (previous.models || {})[name];
          const d = minusTokens(row, old);
          const c = old ? Math.max(0, (row.cost || 0) - (old.cost || 0)) : row.cost || 0;
          if ((d.input || d.cached || d.output || c)) models[name] = { ...d, cost: c };
        }
        cost = current.cost != null && previous.cost != null ? Math.max(0, current.cost - previous.cost) : null;
      }
    } else if (!resumed) {
      tokens = current.tokens; cost = current.cost; models = current.models;
    } else {
      // An older session has no Roost baseline yet. The SDK's `usage` is per-turn
      // for the main loop; prefer that honest partial count over the lifetime total.
      tokens = turnTokens(m.usage);
    }
  } else {
    tokens = turnTokens(m.usage);
    if (current.cost != null && previous && previous.cost != null) cost = Math.max(0, current.cost - previous.cost);
    else if (!resumed) cost = current.cost;
    current.tokens = previous && previous.tokens || null;
    current.models = previous && previous.models || null;
  }
  return { current, tokens, cost, models };
}

function resolvedClaudeModel(model) {
  const rows = claudeModels.list || [];
  const row = model
    ? rows.find((r) => r.value === model || r.resolvedModel === model)
    : rows.find((r) => r.value === 'default');
  return (row && row.resolvedModel) || model || null;
}

// ------------------------------------------------------------------ SSE fan-out
// `since` and `ep` say where the client left off: the last event it has and the session
// that event came from. A different session (roost restarted, or the chat was closed
// and started again) numbers its events afresh, so all of its events are replayed;
// the snapshot's `ep` tells a reconnecting client that whatever the old session did
// after it lost track is only in the transcript. `gap` says the events it missed are
// no longer all buffered here.
function watch(key, res, since, ep) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  if (!watchers.has(key)) watchers.set(key, new Set());
  watchers.get(key).add(res);
  const s = sessions.get(key);
  if (s) {
    const same = !ep || ep === s.epoch;
    const gap = same && since > 0 && s.events.length > 0 && s.events[0].seq > since + 1;
    const from = same ? since : 0;
    if (!gap) for (const ev of s.events) if (ev.seq > from) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.write(`data: ${JSON.stringify({ t: 'snapshot', status: s.status, model: s.model, runningModel: s.runModel || null, mode: s.mode, live: true, seq: s.seq, ep: s.epoch, gap: gap || undefined })}\n\n`);
  } else {
    res.write(`data: ${JSON.stringify({ t: 'snapshot', status: 'offline', live: false, seq: 0 })}\n\n`);
  }
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  res.on('close', () => {
    clearInterval(ping);
    const set = watchers.get(key);
    if (set) { set.delete(res); if (!set.size) watchers.delete(key); }
  });
}

// ------------------------------------------------------------------ base session
class LiveSession {
  constructor({ tool, key, id, cwd, model, mode }) {
    this.tool = tool;
    this.keys = new Set([key]);
    this.id = id || null;
    this.cwd = cwd;
    const saved = savedSettings(tool, id ? `${tool}:${id}` : key);
    this.model = validModel(model) ? model : saved.model || '';
    this.mode = (validMode(tool, mode) && mode) || saved.mode || BUILTIN_MODE[tool];
    this.modelPicked = validModel(model) || saved.model != null; // an explicit pick, not the tool's own default
    this.events = [];
    this.seq = 0;
    this.epoch = crypto.randomBytes(4).toString('hex'); // which session numbered the events (see watch)
    this.status = 'starting';
    this.pending = new Map();
    this.lastActive = Date.now();
    this.turnStarted = 0;
    this.background = []; // live background tasks: [{ id, type, description }]
    this.board = new Board(this); // Mission Control's summary, kept up to date by emit()
  }

  get key() { return `${this.tool}:${this.id || [...this.keys][0].split(':')[1]}`; }

  addKey(key) {
    if (this.keys.has(key)) return;
    this.keys.add(key);
    sessions.set(key, this);
  }

  // `hint` is for the board only (e.g. a tool's output before clipping); it is not sent.
  emit(ev, hint) {
    ev.seq = ++this.seq;
    ev.ep = this.epoch;
    ev.at = Date.now();
    try { this.board.update(ev, hint); } catch (e) { console.error('roost: board update failed:', e.message); }
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    const sent = new Set();
    for (const k of this.keys) for (const res of watchers.get(k) || []) if (!sent.has(res)) { sent.add(res); res.write(line); }
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit({ t: 'status', status });
  }

  // `answers` is for a question (AskUserQuestion): { "<question text>": "<answer>" }.
  answer(id, decision, message, answers) {
    const p = this.pending.get(id);
    if (!p) throw Object.assign(new Error('that request is no longer pending'), { status: 409 });
    if (p.questions) {
      // Allowing a question without answers runs it with nothing to read back.
      if (decision === 'allow' || decision === 'always') throw Object.assign(new Error('this is a question: send its answers'), { status: 400 });
      if (decision === 'answer') {
        answers = questionAnswers(p.questions, answers);
        if (!answers) throw Object.assign(new Error('answer every question'), { status: 400 });
      }
    } else if (decision === 'answer') throw Object.assign(new Error('that request is not a question'), { status: 400 });
    this.pending.delete(id);
    p.resolve(decision, message, answers);
    this.emit({ t: 'permission-resolved', id, decision, message: message || null, answers: decision === 'answer' ? answers : undefined });
    if (!this.pending.size) this.setStatus('tool');
  }

  touch() { this.lastActive = Date.now(); }

  // Mid-turn: a message sent now joins the running turn instead of starting one.
  get busy() { return BUSY_STATUS.has(this.status); }

  remember(patch, asDefault) { rememberSettings(this.tool, this.id, patch, asDefault); }

  // The agent changed its own mode (an "always allow" that switches mode, leaving plan
  // mode, ...): follow it so the picker and the saved setting stay true.
  followMode(mode) {
    if (!validMode(this.tool, mode) || mode === this.mode) return;
    this.mode = mode;
    this.remember({ mode }, false);
    this.emit({ t: 'settings', mode });
  }
}

// ------------------------------------------------------------------ Claude (Agent SDK)
let sdkPromise = null;
const loadSdk = () => (sdkPromise = sdkPromise || import('@anthropic-ai/claude-agent-sdk'));

class ClaudeSession extends LiveSession {
  async start() {
    const { query } = await loadSdk();
    // Everything belonging to one SDK process lives on `run`, so a restart can't be
    // confused by the previous process winding down.
    const run = {
      queue: [], wake: null, ended: false, abort: new AbortController(),
      resumed: !!this.id, usage: savedUsage('claude', this.id),
    };
    this.run = run;
    async function* input() {
      while (!run.ended) {
        if (run.queue.length) { yield run.queue.shift(); continue; }
        await new Promise((r) => { run.wake = r; });
        run.wake = null;
      }
    }
    const stderr = [];
    const q = query({
      prompt: input(),
      options: {
        cwd: this.cwd,
        resume: this.id || undefined,
        model: this.model || undefined,
        permissionMode: this.mode,
        includePartialMessages: true,
        pathToClaudeCodeExecutable: CLAUDE_BIN,
        env: agentEnv(),
        // Behave like the CLI: Claude Code's own system prompt, plus user/project settings,
        // CLAUDE.md files and MCP servers (e.g. roost's shared browser).
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        settingSources: ['user', 'project', 'local'],
        // Attached files are saved here; let Claude read them like files in the project.
        additionalDirectories: [uploads.ROOT],
        abortController: run.abort,
        stderr: (d) => { stderr.push(String(d)); if (stderr.length > 50) stderr.shift(); },
        canUseTool: (name, toolInput, opts) => this.askPermission(name, toolInput, opts),
      },
    });
    run.q = q;
    this.background = []; // the SDK only reports changes, so a new process starts empty
    this.setStatus('idle');
    (async () => {
      try {
        for await (const m of q) if (this.run === run) this.onMessage(m);
        if (this.run === run) this.setStatus('closed');
      } catch (e) {
        if (this.run === run && !run.ended) {
          const detail = stderr.join('').trim().split('\n').slice(-3).join(' ');
          this.emit({ t: 'notice', level: 'error', text: `Claude stopped: ${e.message}${detail ? ` (${detail})` : ''}` });
          this.setStatus('error');
        }
      } finally {
        run.q = null;
        if (this.run === run) {
          for (const [id, p] of this.pending) { p.resolve('cancel'); this.emit({ t: 'permission-resolved', id, decision: 'cancelled' }); }
          this.pending.clear();
        }
      }
    })();
  }

  get running() { return !!(this.run && this.run.q && !this.run.ended); }

  // Sent mid-turn, Claude Code folds the message into the running turn at its next
  // step (after the current tool call), like typing ahead in the CLI.
  send(text, atts = []) {
    this.touch();
    this.turnStarted = this.turnStarted || Date.now();
    const midTurn = this.busy && this.status !== 'starting';
    this.emit({ t: 'user', text, attachments: atts.length ? atts.map(uploads.publicView) : undefined, queued: midTurn || undefined });
    if (!midTurn) this.setStatus('thinking');
    const content = uploads.claudeContent(text, atts);
    this.run.queue.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: this.id || '' });
    if (this.run.wake) this.run.wake();
  }

  askPermission(name, toolInput, opts) {
    const id = opts.toolUseID || crypto.randomUUID();
    // A question (AskUserQuestion) comes through here too: it's answered, not allowed.
    const questions = name === 'AskUserQuestion' && Array.isArray(toolInput && toolInput.questions) ? toolInput.questions : null;
    const always = questions ? [] : (opts.suggestions || []).filter((s) => s.type === 'addRules' || s.type === 'setMode');
    return new Promise((resolve) => {
      this.pending.set(id, {
        questions,
        resolve: (decision, message, answers) => {
          if (decision === 'answer') {
            resolve({ behavior: 'allow', updatedInput: { ...toolInput, answers } });
          } else if (decision === 'allow' || decision === 'always') {
            resolve({ behavior: 'allow', updatedInput: toolInput, updatedPermissions: decision === 'always' ? always : undefined });
          } else {
            resolve({ behavior: 'deny', message: message || 'The user declined this action.', interrupt: decision === 'cancel' });
          }
        },
      });
      this.emit({
        t: 'permission', id, toolId: opts.toolUseID || null, name, input: toolInput, title: opts.title || null, description: opts.description || null,
        reason: opts.decisionReason || null, always: always.length ? describeAlways(always) : null,
      });
      this.setStatus('waiting');
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => {
          if (this.pending.delete(id)) this.emit({ t: 'permission-resolved', id, decision: 'cancelled' });
        }, { once: true });
      }
    });
  }

  onMessage(m) {
    this.touch();
    if (m.parent_tool_use_id) return; // subagent internals: the Task tool card summarises them
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          const fresh = !this.id;
          this.id = m.session_id;
          // The id Claude actually runs, for the board. this.model stays the pick
          // ('' = Claude's default): saving the full id would pin the chat to it.
          if (m.model) this.runModel = m.model;
          this.addKey(`claude:${m.session_id}`);
          if (fresh) {
            this.remember({ mode: this.mode, model: this.modelPicked ? this.model : undefined }, false);
            this.emit({ t: 'session', key: `claude:${m.session_id}`, id: m.session_id, model: this.model, runningModel: this.runModel || null, mode: m.permissionMode });
          }
          this.followMode(m.permissionMode);
        } else if (m.subtype === 'compact_boundary') {
          this.emit({ t: 'notice', level: 'info', text: 'Context compacted' });
        } else if (m.subtype === 'status') {
          if (m.status === 'compacting') this.emit({ t: 'notice', level: 'info', text: 'Compacting context…' });
          this.followMode(m.permissionMode);
        } else if (m.subtype === 'background_tasks_changed') {
          // The full set each time; ambient tasks (watchers and the like) aren't work.
          this.background = (m.tasks || []).filter((t) => !t.ambient)
            .map((t) => ({ id: t.task_id, type: t.task_type, description: t.description }));
        }
        break;
      case 'stream_event': {
        const e = m.event || {};
        if (e.type === 'message_start') this.setStatus('thinking');
        else if (e.type === 'content_block_start' && e.content_block) {
          if (e.content_block.type === 'text') this.setStatus('responding');
          else if (e.content_block.type === 'tool_use') this.setStatus('tool');
        } else if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') {
          this.emit({ t: 'delta', text: e.delta.text });
        }
        break;
      }
      case 'assistant':
        for (const b of (m.message && m.message.content) || []) {
          if (b.type === 'text' && b.text) this.emit({ t: 'text', text: b.text });
          else if (b.type === 'thinking') this.emit({ t: 'reasoning', text: b.thinking || '' });
          else if (b.type === 'tool_use') this.emit({ t: 'tool', id: b.id, name: b.name, input: b.input });
        }
        break;
      case 'user':
        for (const b of Array.isArray(m.message && m.message.content) ? m.message.content : []) {
          if (b.type !== 'tool_result') continue;
          this.emit(claudeToolResult(b, m.tool_use_result), { full: claudeFullOutput(b, m.tool_use_result), result: m.tool_use_result });
        }
        if (this.status !== 'waiting') this.setStatus('thinking');
        break;
      case 'result':
        {
          const usage = claudeUsageDelta(m, this.run && this.run.usage, !!(this.run && this.run.resumed));
          if (this.run) this.run.usage = usage.current;
          rememberUsage('claude', this.id, usage.current);
          this.emit({
            t: 'result', ok: !m.is_error, durationMs: m.duration_ms, cost: usage.cost,
            tokens: usage.tokens, models: usage.models,
            error: m.is_error ? clip(m.result || m.subtype, 2000) : null,
          });
        }
        if (m.is_error) claudeAuth.noteError(m.result);
        this.turnStarted = 0;
        this.setStatus('idle');
        break;
    }
  }

  async interrupt() {
    if (this.run && this.run.q) await this.run.q.interrupt().catch(() => {});
  }

  async setMode(mode) {
    if (!validMode('claude', mode)) throw Object.assign(new Error('unknown Claude mode'), { status: 400 });
    if (this.run && this.run.q) await this.run.q.setPermissionMode(mode);
    this.mode = mode;
    this.remember({ mode }, true);
    this.emit({ t: 'notice', level: 'info', text: `Permission mode: ${mode}` });
  }

  async setModel(model) {
    if (!validModel(model)) throw Object.assign(new Error('bad model name'), { status: 400 });
    if (this.run && this.run.q) await this.run.q.setModel(model || undefined);
    this.model = model;
    this.runModel = resolvedClaudeModel(model);
    this.modelPicked = true;
    this.remember({ model }, true);
    this.emit({ t: 'settings', model, runningModel: this.runModel || null });
    this.emit({ t: 'notice', level: 'info', text: `Model: ${model || 'default'}` });
  }

  close() {
    const run = this.run;
    if (!run) return;
    run.ended = true;
    if (run.wake) run.wake();
    try { run.abort.abort(); } catch {}
  }
}

// A question's answers, keyed by question text as Claude Code expects, or null unless
// every question has one. A multi-select answer is its labels joined with ", ".
function questionAnswers(questions, answers) {
  if (!answers || typeof answers !== 'object') return null;
  const out = {};
  for (const q of questions) {
    const a = answers[q.question];
    const v = Array.isArray(a) ? a.map((x) => String(x).trim()).filter(Boolean).join(', ') : typeof a === 'string' ? a.trim() : '';
    if (!v) return null;
    out[q.question] = clip(v, 4000);
  }
  return out;
}

// A label for what "Always allow" will do: allow-list rules ("Bash(npm test:*)"),
// or, when Claude suggests a mode switch instead, "mode:<mode>".
function describeAlways(updates) {
  const rules = [];
  let mode = null;
  for (const u of updates) {
    if (u.type === 'setMode') mode = mode || u.mode;
    else for (const r of u.rules || []) rules.push(r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);
  }
  return rules.length ? rules.join(', ') : mode ? `mode:${mode}` : null;
}

// A tool's output before clipping, so the board's tail shows how it really ended.
function claudeFullOutput(block, extra) {
  if (extra && typeof extra === 'object' && (typeof extra.stdout === 'string' || typeof extra.stderr === 'string')) {
    return [extra.stdout, extra.stderr].filter(Boolean).join('\n');
  }
  return toText(block.content);
}

function claudeToolResult(block, extra) {
  const ev = { t: 'tool-result', id: block.tool_use_id, ok: !block.is_error, text: clip(toText(block.content)) };
  if (extra && typeof extra === 'object') {
    if (Array.isArray(extra.structuredPatch)) ev.patch = extra.structuredPatch;
    if (typeof extra.stdout === 'string' || typeof extra.stderr === 'string') {
      ev.text = clip([extra.stdout, extra.stderr].filter(Boolean).join('\n'));
      if (extra.interrupted) ev.ok = false;
    }
    if (extra.type === 'create' && typeof extra.content === 'string') ev.created = true;
  }
  return ev;
}

// ------------------------------------------------------------------ Codex (app-server)
// Codex's own sandbox (bubblewrap) can't create namespaces inside an unprivileged
// container, so commands run unsandboxed: the container is the boundary and the
// approval policy is what keeps you in the loop.
const CODEX_MODES = {
  ask: { approvalPolicy: 'untrusted', sandbox: 'danger-full-access' },      // asks before anything not known-safe
  auto: { approvalPolicy: 'on-request', sandbox: 'danger-full-access' },    // Codex decides when to ask
  'full-access': { approvalPolicy: 'never', sandbox: 'danger-full-access' }, // never asks
};

class CodexSession extends LiveSession {
  async start() {
    this.rpcId = 0;
    this.calls = new Map();
    this.turnId = null;
    this.turnStarting = false;
    this.queued = []; // inputs waiting for the next turn
    const proc = spawn(CODEX_BIN, ['app-server'], { cwd: this.cwd, env: agentEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.ended = false;
    const stderr = [];
    proc.stderr.on('data', (d) => { stderr.push(String(d)); if (stderr.length > 50) stderr.shift(); });
    proc.on('error', (e) => this.emit({ t: 'notice', level: 'error', text: `Couldn't start Codex: ${e.message}` }));
    proc.on('exit', (code) => {
      if (this.proc !== proc) return; // an older process we replaced
      for (const [, c] of this.calls) c.reject(new Error(`codex exited (${code})`));
      this.calls.clear();
      if (!this.ended) {
        const detail = stderr.join('').trim().split('\n').slice(-3).join(' ');
        this.emit({ t: 'notice', level: 'error', text: `Codex stopped (exit ${code})${detail ? `: ${detail}` : ''}` });
        this.setStatus('error');
      } else this.setStatus('closed');
      this.proc = null;
    });
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      if (this.proc !== proc) return;
      let m;
      try { m = JSON.parse(line); } catch { return; }
      this.onRpc(m);
    });
    await this.call('initialize', { clientInfo: { name: 'roost', title: 'roost', version: '1' }, capabilities: null });
    this.notify('initialized', {});
    const opts = { cwd: this.cwd, model: this.model || null, ...CODEX_MODES[this.mode] };
    const r = this.id ? await this.call('thread/resume', { threadId: this.id, ...opts }) : await this.call('thread/start', opts);
    const fresh = !this.id;
    this.id = r.thread.id;
    // The model Codex runs, for the board; this.model stays the pick ('' = Codex's
    // default), so a chat on the default isn't pinned to today's default model.
    this.runModel = r.model || null;
    this.addKey(`codex:${this.id}`);
    if (fresh) this.remember({ mode: this.mode, model: this.modelPicked ? this.model : undefined }, false);
    if (fresh) this.emit({ t: 'session', key: `codex:${this.id}`, id: this.id, model: this.model, mode: this.mode });
    this.setStatus('idle');
  }

  get running() { return !!this.proc; }

  call(method, params) {
    const id = ++this.rpcId;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  notify(method, params) { this.write({ method, params }); }
  write(m) { if (this.proc) this.proc.stdin.write(JSON.stringify(m) + '\n'); }

  onRpc(m) {
    this.touch();
    if (m.id != null && !m.method) { // response to our call
      const c = this.calls.get(m.id);
      if (!c) return;
      this.calls.delete(m.id);
      if (m.error) c.reject(new Error(m.error.message || JSON.stringify(m.error)));
      else c.resolve(m.result);
      return;
    }
    if (m.id != null && m.method) return this.onServerRequest(m);
    const p = m.params || {};
    switch (m.method) {
      case 'turn/started':
        this.turnId = p.turn && p.turn.id;
        this.setStatus('thinking');
        break;
      case 'item/agentMessage/delta':
        this.setStatus('responding');
        this.emit({ t: 'delta', text: p.delta || '' });
        break;
      case 'item/commandExecution/outputDelta':
        this.emit({ t: 'tool-output', id: p.itemId, text: p.delta || '' });
        break;
      case 'item/started':
        this.onItem(p.item, false);
        break;
      case 'item/completed':
        this.onItem(p.item, true);
        break;
      case 'thread/tokenUsage/updated':
        this.lastUsage = p.tokenUsage && p.tokenUsage.last;
        this.countTurnTokens(p.tokenUsage);
        break;
      case 'turn/plan/updated': // Codex's plan is the board's to-do list
        this.board.setTodos((p.plan || []).map((x) => ({ text: x.step, status: x.status === 'inProgress' ? 'in_progress' : x.status })));
        break;
      case 'turn/completed': {
        const t = p.turn || {};
        const u = this.lastUsage;
        this.emit({
          t: 'result', ok: t.status === 'completed', durationMs: this.turnStarted ? Date.now() - this.turnStarted : null, cost: null,
          tokens: u ? { input: u.inputTokens || 0, cached: u.cachedInputTokens || 0, output: (u.outputTokens || 0) + (u.reasoningOutputTokens || 0) } : null,
          error: t.status === 'failed' ? clip((t.error && (t.error.message || JSON.stringify(t.error))) || 'turn failed', 2000) : t.status === 'interrupted' ? 'Interrupted' : null,
        }, { tokens: this.turnTokens });
        this.turnTokens = null;
        this.turnBase = null;
        this.lastTurnDone = t.id || this.turnId;
        this.turnId = null;
        this.turnStarted = 0;
        this.setStatus('idle');
        if (!this.turnStarting) this.flushQueued();
        break;
      }
      case 'error':
        this.emit({ t: 'notice', level: 'error', text: clip((p.error && p.error.message) || p.message || JSON.stringify(p), 2000) });
        break;
      case 'thread/compacted':
        this.emit({ t: 'notice', level: 'info', text: 'Context compacted' });
        break;
    }
  }

  onItem(item, done) {
    if (!item) return;
    switch (item.type) {
      case 'agentMessage':
        if (done && item.text) this.emit({ t: 'text', text: item.text });
        break;
      case 'reasoning':
        if (done) this.emit({ t: 'reasoning', text: (item.summary || []).join('\n') });
        else this.setStatus('thinking');
        break;
      case 'commandExecution':
        if (!done) { this.setStatus('tool'); this.emit({ t: 'tool', id: item.id, name: 'Bash', input: { command: item.command, cwd: item.cwd } }); }
        else this.emit({ t: 'tool-result', id: item.id, ok: item.status === 'completed' && (item.exitCode == null || item.exitCode === 0), exitCode: item.exitCode, text: clip(item.aggregatedOutput || '') }, { full: item.aggregatedOutput || '' });
        break;
      case 'fileChange':
        if (!done) {
          this.setStatus('tool');
          this.emit({ t: 'tool', id: item.id, name: 'Patch', input: { changes: (item.changes || []).map((c) => ({ path: c.path, kind: c.kind && c.kind.type })) } });
        } else {
          this.emit({ t: 'tool-result', id: item.id, ok: item.status === 'completed', text: '', diff: (item.changes || []).map((c) => ({ path: c.path, kind: c.kind && c.kind.type, diff: clip(c.diff) })) });
        }
        break;
      case 'mcpToolCall':
        if (!done) this.emit({ t: 'tool', id: item.id, name: `${item.server}.${item.tool}`, input: item.arguments });
        else this.emit({ t: 'tool-result', id: item.id, ok: item.status === 'completed', text: clip(toText(item.result && item.result.content) || (item.error && item.error.message) || '') });
        break;
      case 'webSearch':
        if (!done) this.emit({ t: 'tool', id: item.id, name: 'WebSearch', input: { query: item.query || '' } });
        else this.emit({ t: 'tool-result', id: item.id, ok: true, text: '' });
        break;
      case 'contextCompaction':
        if (done) this.emit({ t: 'notice', level: 'info', text: 'Context compacted' });
        break;
    }
  }

  // Codex reports the thread's running total (and the last model call); a turn's tokens
  // are the total now less the total before its first call. Normalised like Claude's:
  // input excludes cached input, so input + cached + output is everything.
  countTurnTokens(u) {
    if (!u || !u.total) return;
    const norm = (b) => ({
      input: Math.max(0, (b.inputTokens || 0) - (b.cachedInputTokens || 0)),
      cached: b.cachedInputTokens || 0,
      output: b.totalTokens ? Math.max(0, b.totalTokens - (b.inputTokens || 0)) : b.outputTokens || 0,
    });
    const total = norm(u.total);
    if (!this.turnBase) {
      const last = u.last ? norm(u.last) : { input: 0, cached: 0, output: 0 };
      this.turnBase = { input: total.input - last.input, cached: total.cached - last.cached, output: total.output - last.output };
    }
    this.turnTokens = { input: total.input - this.turnBase.input, cached: total.cached - this.turnBase.cached, output: total.output - this.turnBase.output };
  }

  onServerRequest(m) {
    const p = m.params || {};
    const reply = (result) => this.write({ id: m.id, result });
    if (m.method === 'item/commandExecution/requestApproval' || m.method === 'item/fileChange/requestApproval') {
      // Switched to full access mid-turn: the turn still runs under the policy it started
      // with, so answer for the user rather than keep asking.
      if (this.mode === 'full-access') { reply({ decision: 'accept' }); return; }
      const isCmd = m.method.includes('commandExecution');
      const id = String(p.approvalId || p.itemId || m.id);
      this.pending.set(id, {
        resolve: (decision) => reply({ decision: decision === 'always' ? 'acceptForSession' : decision === 'allow' ? 'accept' : decision === 'cancel' ? 'cancel' : 'decline' }),
      });
      this.emit({
        t: 'permission', id, toolId: p.itemId, name: isCmd ? 'Bash' : 'Patch',
        input: isCmd ? { command: p.command, cwd: p.cwd } : { grantRoot: p.grantRoot },
        title: isCmd ? 'Run a command' : 'Apply file changes', description: p.reason || null, always: 'for the rest of this session',
      });
      this.setStatus('waiting');
      return;
    }
    // Anything else we don't support yet: decline politely so the turn can continue.
    this.write({ id: m.id, error: { code: -32601, message: `roost does not support ${m.method}` } });
  }

  // Mid-turn, the message steers the running turn (turn/steer), so Codex reads it at its
  // next step. If the turn can't take it (it is just starting or ending, or is a review or
  // compaction), it waits and starts the next turn.
  send(text, atts = []) {
    this.touch();
    const input = uploads.codexInput(text, atts);
    const midTurn = this.turnStarting || !!this.turnId;
    this.emit({ t: 'user', text, attachments: atts.length ? atts.map(uploads.publicView) : undefined, queued: midTurn || undefined });
    if (!midTurn) return this.startTurn(input);
    if (this.turnStarting || !this.turnId) { this.queued.push(input); return; }
    this.call('turn/steer', { threadId: this.id, expectedTurnId: this.turnId, input }).catch(() => {
      if (this.turnId || this.turnStarting) this.queued.push(input); else this.startTurn(input);
    });
  }

  startTurn(input) {
    this.turnStarted = Date.now();
    this.turnStarting = true;
    this.setStatus('thinking');
    // The approval policy goes with every turn, so a mode change applies without a restart.
    const { approvalPolicy } = CODEX_MODES[this.mode];
    this.call('turn/start', { threadId: this.id, input, approvalPolicy }).then((r) => {
      // turn/started may come before or after this reply; a turn that already finished stays finished.
      if (r && r.turn && r.turn.id && r.turn.id !== this.lastTurnDone) this.turnId = this.turnId || r.turn.id;
    }, (e) => {
      this.emit({ t: 'notice', level: 'error', text: `Couldn't start the turn: ${e.message}` });
      this.setStatus('error');
    }).finally(() => {
      this.turnStarting = false;
      // Messages that arrived while the turn was starting: steer them in now.
      const waiting = this.queued.splice(0);
      if (!waiting.length) return;
      if (this.turnId) {
        for (const inp of waiting) {
          this.call('turn/steer', { threadId: this.id, expectedTurnId: this.turnId, input: inp }).catch(() => this.queued.push(inp));
        }
      } else this.flushQueued(waiting);
    });
  }

  // The turn ended with messages still waiting: they become the next turn.
  flushQueued(waiting = this.queued.splice(0)) {
    if (waiting.length) this.startTurn(waiting.flat());
  }

  async interrupt() {
    if (this.turnId) await this.call('turn/interrupt', { threadId: this.id, turnId: this.turnId }).catch(() => {});
  }

  async setMode(mode) {
    if (!CODEX_MODES[mode]) throw Object.assign(new Error('unknown Codex mode'), { status: 400 });
    // The policy is sent with each turn (see send). A turn already running keeps the one
    // it started with, except that full access answers its remaining requests itself.
    this.mode = mode;
    this.remember({ mode }, true);
    const midTurn = !!this.turnId;
    this.emit({ t: 'notice', level: 'info', text: `Approval mode: ${mode}${midTurn ? (mode === 'full-access' ? ' (approving the rest of this turn\u2019s requests)' : ' (applies from your next message)') : ''}` });
    if (mode === 'full-access') for (const id of [...this.pending.keys()]) this.answer(id, 'allow');
  }

  async setModel(model) {
    if (!validModel(model)) throw Object.assign(new Error('bad model name'), { status: 400 });
    this.model = model;
    this.modelPicked = true;
    this.remember({ model }, true);
    this.emit({ t: 'notice', level: 'info', text: `Model: ${model || 'default'} (applies from your next message)` });
    this.restartOnNextSend = true;
  }

  // Resolves once the app-server has exited: until then it still holds the thread,
  // and a new one resuming it is refused ("already has an active writer").
  close() {
    this.ended = true;
    const proc = this.proc;
    this.proc = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const kill = setTimeout(() => proc.kill('SIGKILL'), 5000);
      proc.once('exit', () => { clearTimeout(kill); resolve(); });
      proc.kill('SIGTERM');
    });
  }
}

// ------------------------------------------------------------------ history (from transcripts)
// A user message from a transcript, with roost's attachment note turned back into attachments.
function userEvent(text, at) {
  const { text: t, attachments } = uploads.split(text);
  return { t: 'user', text: t, attachments: attachments || undefined, at };
}

async function history(key, limit = 600) {
  const [tool] = key.split(':');
  await chats.scan();
  const file = chats.fileFor(key);
  if (!file) return null;
  const out = [];
  let transcriptMode = null;
  let transcriptModel = null;
  const push = (ev) => { out.push(ev); if (out.length > limit * 2) out.splice(0, out.length - limit); };
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (tool === 'claude') {
      if (d.type === 'user' && validMode('claude', d.permissionMode)) transcriptMode = d.permissionMode;
      if (d.isSidechain || (d.type !== 'user' && d.type !== 'assistant')) continue;
      const c = d.message && d.message.content;
      if (d.type === 'user') {
        if (Array.isArray(c) && c.some((b) => b.type === 'tool_result')) {
          for (const b of c) if (b.type === 'tool_result') push(claudeToolResult(b, d.toolUseResult));
        } else if (!d.isMeta && !d.isCompactSummary) {
          const t = chats.humanText(c);
          if (t) push(userEvent(t, Date.parse(d.timestamp) || null));
        }
      } else if (Array.isArray(c)) {
        for (const b of c) {
          if (b.type === 'text' && b.text) push({ t: 'text', text: b.text, at: Date.parse(d.timestamp) || null });
          else if (b.type === 'tool_use') push({ t: 'tool', id: b.id, name: b.name, input: b.input });
        }
      }
    } else {
      const p = d.payload || {};
      if (d.type === 'turn_context') {
        if (CODEX_POLICY_MODE[p.approval_policy]) transcriptMode = CODEX_POLICY_MODE[p.approval_policy];
        if (validModel(p.model)) transcriptModel = p.model;
        continue;
      }
      if (d.type !== 'response_item') continue;
      if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
        // Codex wraps attached pictures in "<image ...>" / "</image>" text items; they aren't the user's words.
        const text = (p.content || []).filter((x) => !/^<\/?image\b/.test(x.text || '')).map((x) => x.text || '').join('\n');
        if (p.role === 'user') { const t = chats.humanText(text); if (t) push(userEvent(t, Date.parse(d.timestamp) || null)); }
        else if (text) push({ t: 'text', text, at: Date.parse(d.timestamp) || null });
      } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        let input = p.arguments || p.input;
        try { input = JSON.parse(input); } catch {}
        const isShell = /^(shell|exec_command|local_shell)$/.test(p.name);
        if (isShell && input && Array.isArray(input.command)) input = { command: input.command.join(' ') };
        if (p.name === 'apply_patch') push({ t: 'tool', id: p.call_id, name: 'Patch', input: {} });
        else push({ t: 'tool', id: p.call_id, name: isShell ? 'Bash' : p.name, input });
        if (p.name === 'apply_patch') out[out.length - 1].pendingPatch = typeof input === 'string' ? input : (input && input.input) || '';
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const o = typeof p.output === 'string' ? p.output : toText(p.output && (p.output.content || p.output));
        const call = out.find((e) => e.t === 'tool' && e.id === p.call_id);
        const ev = { t: 'tool-result', id: p.call_id, ok: !/exit code: [1-9]|"exit_code":\s*[1-9]/.test(o), text: clip(o) };
        if (call && call.pendingPatch) { ev.diff = [{ path: '', kind: 'patch', diff: clip(call.pendingPatch) }]; delete call.pendingPatch; }
        push(ev);
      }
    }
  }
  const events = out.slice(-limit);
  // The mode the chat should reopen in: a running session's, else the one roost saved,
  // else (Claude chats started in a terminal) the last one the transcript recorded.
  // Same for the model; Claude transcripts only record full model ids, so a Claude chat
  // with no saved pick stays on "Default".
  const s = sessions.get(key);
  const saved = savedSettings(tool, key);
  const mode = (s && s.mode) || saved.mode || transcriptMode || null;
  const model = saved.model != null ? saved.model : tool === 'codex' ? transcriptModel : null;
  return { events, mode, model };
}

// ------------------------------------------------------------------ manager
async function ensure({ key, tool, cwd, model, mode }) {
  let s = key && sessions.get(key);
  // A pending restart (e.g. a Codex model change) waits until the turn is over.
  if (s && s.running && (!s.restartOnNextSend || s.busy)) {
    // The mode the message was sent with wins, even if the picker's own update never arrived.
    if (validMode(s.tool, mode) && mode !== s.mode) await s.setMode(mode);
    return s;
  }
  const id = key && !key.split(':')[1].startsWith('new-') ? key.split(':')[1] : null;
  if (s) { // restart an exited or reconfigured session in place, keeping its event history
    await s.close();
    s.restartOnNextSend = false;
    if (validModel(model)) { s.model = model; s.modelPicked = true; }
    if (validMode(s.tool, mode)) s.mode = mode;
    s.remember({ mode: s.mode, model: validModel(model) ? model : undefined }, false);
  } else {
    if (!cwd || !fs.existsSync(cwd)) throw Object.assign(new Error(`folder not found: ${cwd}`), { status: 400 });
    const Cls = tool === 'codex' ? CodexSession : ClaudeSession;
    s = new Cls({ tool, key: key || `${tool}:new-${crypto.randomBytes(4).toString('hex')}`, id, cwd, model, mode });
    for (const k of s.keys) sessions.set(k, s);
    if (!id) rememberSettings(tool, null, { mode, model }, true); // picked for a new chat
  }
  s.setStatus('starting');
  try {
    await s.start();
  } catch (e) {
    // Don't leave it "starting" for good: that reads as busy, and busy chats are never tidied up.
    await s.close();
    s.emit({ t: 'notice', level: 'error', text: `Couldn't start ${s.tool === 'codex' ? 'Codex' : 'Claude'}: ${e.message}` });
    s.setStatus('error');
    throw e;
  }
  return s;
}

async function send({ key, tool, cwd, text, model, mode, attachments }) {
  const atts = uploads.resolve(attachments);
  if ((!text || !String(text).trim()) && !atts.length) throw Object.assign(new Error('message is empty'), { status: 400 });
  tool = tool || (key && key.split(':')[0]);
  if (tool !== 'claude' && tool !== 'codex') throw Object.assign(new Error('tool must be claude or codex'), { status: 400 });
  if (!cwd && key) {
    await chats.scan();
    const c = chats.get(key);
    cwd = c && c.cwd;
  }
  if (tool === 'claude' && cwd) await new Promise((r) => spawn('/usr/local/bin/roost-trust', [cwd]).on('exit', r).on('error', r));
  const s = await ensure({ key, tool, cwd, model, mode });
  s.send(String(text || '').trim(), atts);
  return { key: s.id ? `${tool}:${s.id}` : [...s.keys][0], pendingKey: [...s.keys][0] };
}

function get(key) {
  const s = sessions.get(key);
  if (!s) throw Object.assign(new Error('this chat is not running in roost'), { status: 404 });
  return s;
}

function list() {
  const seen = new Set();
  const out = [];
  for (const s of sessions.values()) {
    if (seen.has(s)) continue;
    seen.add(s);
    out.push({
      key: s.id ? `${s.tool}:${s.id}` : [...s.keys][0], keys: [...s.keys], tool: s.tool, cwd: s.cwd, status: s.status, running: s.running,
      pending: s.pending.size, background: s.background.length, lastActive: s.lastActive, board: s.board.view(),
    });
  }
  return out;
}

// After signing in to Claude again: every Claude chat restarts in place (keeping its
// history) before its next message, so it picks up the new login. Returns how many.
function restartClaude() {
  let n = 0;
  for (const s of new Set(sessions.values())) {
    if (s.tool !== 'claude') continue;
    s.restartOnNextSend = true;
    n++;
  }
  return n;
}

function close(key) {
  const s = get(key);
  s.close();
  for (const k of s.keys) sessions.delete(k);
}

// Close chats nobody has touched in a while (their history stays in the transcript).
// One still running background work is left alone for longer: closing it would kill
// that work, and the agent is waiting for it to report back.
function shouldClose(s, now = Date.now()) {
  if (s.status === 'waiting' || s.status === 'thinking' || s.status === 'responding' || s.status === 'tool') return false;
  return now - s.lastActive > (s.background.length ? BG_CLOSE_MS : IDLE_CLOSE_MS);
}
setInterval(() => {
  for (const s of new Set(sessions.values())) {
    if (shouldClose(s)) {
      s.close();
      for (const k of s.keys) sessions.delete(k);
    }
  }
}, 60 * 1000).unref();

// ------------------------------------------------------------------ models & renaming
// Codex's model list comes from a short-lived app-server; answer from the cache at
// once and refresh it in the background, so the UI never waits on it.
let codexModels = { at: 0, list: null, loading: null };
function refreshCodexModels() {
  if (codexModels.loading) return codexModels.loading;
  codexModels.loading = codexModelList()
    .then((list) => { codexModels.list = list; })
    .catch(() => {})
    .finally(() => { codexModels.at = Date.now(); codexModels.loading = null; });
  return codexModels.loading;
}
// Claude Code's own list (Query.supportedModels): its aliases, their names, and what
// its default resolves to for this account, so "Default" can say which model that is.
// Asked of a short-lived Claude Code process that never gets a prompt.
// Signed out, Claude Code offers a different list, so one fetched then (e.g. while a
// login had ended) is dropped once the sign-in state changes.
let claudeModels = { at: 0, list: null, loading: null, signedIn: null };
const CLAUDE_FALLBACK = [{ v: '', label: 'Default model' }, { v: 'opus', label: 'Opus' }, { v: 'fable', label: 'Fable' }, { v: 'sonnet', label: 'Sonnet' }, { v: 'haiku', label: 'Haiku' }];
function refreshClaudeModels() {
  if (claudeModels.loading) return claudeModels.loading;
  claudeModels.loading = (async () => {
    const auth = await claudeAuth.status().catch(() => null);
    const { query } = await loadSdk();
    const abort = new AbortController();
    async function* noPrompt() { await new Promise((r) => abort.signal.addEventListener('abort', r)); }
    const q = query({ prompt: noPrompt(), options: {
      cwd: process.env.HOME || '/', pathToClaudeCodeExecutable: CLAUDE_BIN, env: agentEnv(), settingSources: ['user'], abortController: abort,
    } });
    let timer;
    try {
      const rows = await Promise.race([q.supportedModels(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 30000); })]);
      if (Array.isArray(rows) && rows.length) { claudeModels.list = rows; claudeModels.signedIn = auth ? auth.signedIn : null; }
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  })()
    .catch((e) => console.error('roost: could not list Claude models:', e.message))
    .finally(() => { claudeModels.at = Date.now(); claudeModels.loading = null; });
  return claudeModels.loading;
}
function claudePicker() {
  const rows = claudeModels.list;
  if (!rows) return CLAUDE_FALLBACK;
  const named = (id) => (rows.find((r) => r.value !== 'default' && r.resolvedModel === id) || {}).displayName;
  const def = rows.find((r) => r.value === 'default');
  const defName = def && (named(def.resolvedModel) || def.resolvedModel);
  return [
    { v: '', label: defName ? `Default (${defName})` : 'Default model' },
    ...rows.filter((r) => !r.overflow && r.value !== 'default').map((r) => ({ v: r.value, label: r.displayName || r.value, id: r.resolvedModel })),
  ];
}

async function models() {
  const auth = claudeAuth.cached();
  if (claudeModels.list && auth && claudeModels.signedIn != null && claudeModels.signedIn !== auth.signedIn) {
    claudeModels.list = null; // serve the fallback until the new list arrives
    claudeModels.at = 0;
  }
  const stale = (c) => Date.now() - c.at > (c.list ? 3600 : 120) * 1000;
  const waits = [];
  if (stale(claudeModels)) { const p = refreshClaudeModels(); if (!claudeModels.list) waits.push(p); }
  if (stale(codexModels)) { const p = refreshCodexModels(); if (!codexModels.list) waits.push(p); }
  if (waits.length) await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 1500))]);
  return { claude: claudePicker(), codex: [{ v: '', label: 'Default model' }, ...(codexModels.list || [])], defaults: chatDefaults() };
}
setTimeout(refreshCodexModels, 5000).unref(); // warm the caches after start-up
setTimeout(refreshClaudeModels, 3000).unref();

// Ask a short-lived `codex app-server` which models this account can use.
function codexModelList() {
  return new Promise((resolve, reject) => {
    const proc = spawn(CODEX_BIN, ['app-server'], { cwd: process.env.HOME || '/', stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { proc.kill(); reject(new Error('timeout')); }, 15000);
    const send = (m) => proc.stdin.write(JSON.stringify(m) + '\n');
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      let m;
      try { m = JSON.parse(line); } catch { return; }
      if (m.id === 1) { send({ method: 'initialized', params: {} }); send({ id: 2, method: 'model/list', params: {} }); }
      if (m.id === 2) {
        clearTimeout(timer);
        proc.kill();
        if (m.error) return reject(new Error(m.error.message));
        resolve(((m.result && m.result.data) || []).filter((x) => !x.hidden).map((x) => ({ v: x.model || x.id, label: x.displayName || x.model || x.id })));
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'roost', title: 'roost', version: '1' }, capabilities: null } });
  });
}

async function rename(key, title) {
  title = String(title || '').trim().slice(0, 120);
  if (!title) throw Object.assign(new Error('title is empty'), { status: 400 });
  const [tool, id] = key.split(':');
  if (tool !== 'claude') throw Object.assign(new Error('Renaming Codex chats isn\'t supported yet'), { status: 400 });
  const { renameSession } = await loadSdk();
  await renameSession(id, title);
}

module.exports = { watch, send, get, list, close, restartClaude, history, models, rename, CODEX_MODES };
