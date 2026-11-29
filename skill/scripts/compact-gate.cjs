// Safe-point gate for compaction (usage-limits skill, section 7).
// Claude Code compacts on its own at CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (settings.json env). This PreCompact hook decides
// WHEN: an AUTO compaction is held (exit 2) while the session has marked itself "unsafe" (agents running, a merge or a
// production step mid-way). It retries on the next turn. A held compaction always goes through once the context is
// >= FORCE_PCT, after MAX_BLOCKS holds in a row, or when the mark is older than STALE_H. A manual /compact is never held.
// When it lets a compaction through, it prints the session's own notes (what the summary must keep) to stdout.
//
// CLI (the session runs these through Bash; the session id comes from CLAUDE_CODE_SESSION_ID):
//   node <skill>/scripts/compact-gate.cjs mark unsafe "<what is running>"
//   node <skill>/scripts/compact-gate.cjs mark safe
//   node <skill>/scripts/compact-gate.cjs notes "<what the summary must keep: files, next step, running work>"
//   node <skill>/scripts/compact-gate.cjs status
//   node <skill>/scripts/compact-gate.cjs --self-test
// Files, in <config>/usage-sessions (the folder statusline.cjs writes; <config> is $CLAUDE_CONFIG_DIR, else ~/.claude):
// <id>.json (context %, read only), <id>.compact-state.json, <id>.compact-notes.md, compact-gate.log. Never fails a session.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const FORCE_PCT = 85, MAX_BLOCKS = 6, STALE_H = 3, CTX_FRESH_MIN = 15;
const DIR = process.env.COMPACT_GATE_DIR || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'usage-sessions');
const okId = (id) => /^[A-Za-z0-9_-]+$/.test(String(id || ''));
const f = (id, ext) => path.join(DIR, id + ext);
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
const write = (p, s) => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(p, s); } catch (e) { /* never break */ } };
const log = (line) => { try { fs.mkdirSync(DIR, { recursive: true }); fs.appendFileSync(path.join(DIR, 'compact-gate.log'), new Date().toISOString() + ' ' + line + '\n'); } catch (e) { /* ignore */ } };

function contextPct(id, now) {
  const j = readJson(f(id, '.json'));
  if (!j || !j.context_window || typeof j.context_window.used_percentage !== 'number') return null;
  const at = Date.parse(j.at || '');
  if (!at || now - at > CTX_FRESH_MIN * 60000) return null;
  return j.context_window.used_percentage;
}

// Pure decision: returns { hold, why }.
function decide({ trigger, state, ctx, now }) {
  if (trigger !== 'auto') return { hold: false, why: 'manual' };
  if (!state || state.state !== 'unsafe') return { hold: false, why: 'safe' };
  const at = Date.parse(state.at || '');
  if (!at || now - at > STALE_H * 3600000) return { hold: false, why: 'stale-mark' };
  if (typeof ctx === 'number' && ctx >= FORCE_PCT) return { hold: false, why: 'force-ctx-' + ctx };
  if ((state.blocks || 0) >= MAX_BLOCKS) return { hold: false, why: 'force-max-blocks' };
  return { hold: true, why: 'unsafe: ' + (state.reason || '') };
}

const STANDARD = 'Compaction notes (compact-gate.cjs): keep every decision the user made with their words, the open items and their'
  + ' owners, the exact next step, the files and commands that matter, and anything still running (agent ids, PIDs, monitors, crons).';

function hook(raw) {
  let j = {};
  try { j = JSON.parse(raw); } catch (e) { process.exit(0); }
  const id = String(j.session_id || '');
  if (!okId(id)) process.exit(0);
  const now = Date.now();
  const state = readJson(f(id, '.compact-state.json'));
  const ctx = contextPct(id, now);
  const d = decide({ trigger: j.trigger, state, ctx, now });
  log(id.slice(0, 8) + ' trigger=' + j.trigger + ' ctx=' + ctx + ' ' + (d.hold ? 'HELD' : 'ALLOWED') + ' (' + d.why + ')');
  if (d.hold) {
    write(f(id, '.compact-state.json'), JSON.stringify({ ...state, blocks: (state.blocks || 0) + 1 }));
    process.stderr.write('Compaction held by compact-gate: this session is marked unsafe (' + (state.reason || 'no reason') + ').'
      + ' It retries next turn. When the step ends, run: node ' + __filename + ' mark safe');
    process.exit(2);
  }
  if (state && state.blocks) write(f(id, '.compact-state.json'), JSON.stringify({ ...state, blocks: 0 }));
  let notes = '';
  try { notes = fs.readFileSync(f(id, '.compact-notes.md'), 'utf8').trim(); } catch (e) { /* none */ }
  process.stdout.write(STANDARD + (notes ? '\nSession notes:\n' + notes : ''));
  process.exit(0);
}

function cli(args) {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!okId(id)) { console.error('CLAUDE_CODE_SESSION_ID is not set'); process.exit(1); }
  const [cmd, a, b] = args;
  if (cmd === 'mark' && (a === 'safe' || a === 'unsafe')) {
    write(f(id, '.compact-state.json'), JSON.stringify({ state: a, reason: a === 'unsafe' ? (b || '') : '', at: new Date().toISOString(), blocks: 0 }));
    console.log('compact-gate: marked ' + a + (b ? ' (' + b + ')' : ''));
  } else if (cmd === 'notes') {
    write(f(id, '.compact-notes.md'), String(a || '') + '\n');
    console.log('compact-gate: notes saved (' + String(a || '').length + ' chars)');
  } else if (cmd === 'status') {
    console.log(JSON.stringify({ state: readJson(f(id, '.compact-state.json')), ctx: contextPct(id, Date.now()) }));
  } else { console.error('usage: mark safe | mark unsafe "<reason>" | notes "<text>" | status | --self-test'); process.exit(1); }
}

function selfTest() {
  const assert = require('assert');
  const now = Date.parse('2026-11-29T00:00:00Z'), fresh = new Date(now - 60000).toISOString(), old = new Date(now - 4 * 3600000).toISOString();
  const U = (x) => ({ state: 'unsafe', reason: 'r', at: fresh, blocks: 0, ...x });
  assert.strictEqual(decide({ trigger: 'manual', state: U(), ctx: 50, now }).hold, false, 'manual never held');
  assert.strictEqual(decide({ trigger: 'auto', state: null, ctx: 60, now }).hold, false, 'no mark = allow');
  assert.strictEqual(decide({ trigger: 'auto', state: { state: 'safe', at: fresh }, ctx: 60, now }).hold, false, 'safe = allow');
  assert.strictEqual(decide({ trigger: 'auto', state: U(), ctx: 60, now }).hold, true, 'unsafe = hold');
  assert.strictEqual(decide({ trigger: 'auto', state: U(), ctx: null, now }).hold, true, 'unsafe, ctx unknown = hold');
  assert.strictEqual(decide({ trigger: 'auto', state: U(), ctx: FORCE_PCT, now }).hold, false, 'force at FORCE_PCT');
  assert.strictEqual(decide({ trigger: 'auto', state: U({ blocks: MAX_BLOCKS }), ctx: 60, now }).hold, false, 'force after MAX_BLOCKS');
  assert.strictEqual(decide({ trigger: 'auto', state: U({ at: old }), ctx: 60, now }).hold, false, 'stale mark = allow');
  console.log('compact-gate self-test ok (8 asserts)');
}

const args = process.argv.slice(2);
if (args[0] === '--self-test') selfTest();
else if (args.length) cli(args);
else { let raw = ''; process.stdin.on('data', (c) => { raw += c; }); process.stdin.on('end', () => hook(raw)); }
