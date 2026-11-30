// Safe-point gate for compaction, v2: trigger at 50% context, hold an automatic compaction until the session has found a safe
// moment and prepared for it, then let it through.
//
// How it works (usage-limits skill section 7):
// 1. Claude Code tries an automatic compaction once the context passes CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (settings.json env, 50).
// 2. PreCompact (no args): an AUTO compaction is HELD (exit 2) unless the session ran `mark prepared` in the last
//    PREP_FRESH_MIN minutes. It retries every turn. Forced through only at FORCE_PCT context. A manual /compact is never held.
//    When it lets one through, it prints the session's notes into the summary and resets the mark (next time: prepare again).
// 3. Stop hook (`stop`): at the end of a turn, once the context is >= the trigger and the session is not prepared, it blocks
//    the stop ONCE per NAG_MIN with the instruction: if anything runs, `mark unsafe "<what>"`; if nothing runs, PREPARE
//    (the 5 steps), save notes, `mark prepared`. The next turn's automatic compaction then goes through.
//    No context file (headless claude -p builders have no status line) = no nag.
//
// CLI (the session runs these through Bash; the session id comes from CLAUDE_CODE_SESSION_ID):
//   node ~/.claude/hooks/compact-gate.cjs notes "<next step; running ids; files to re-read>"
//   node ~/.claude/hooks/compact-gate.cjs mark prepared        (refused without notes)
//   node ~/.claude/hooks/compact-gate.cjs mark unsafe "<what is running>"
//   node ~/.claude/hooks/compact-gate.cjs status
//   node ~/.claude/hooks/compact-gate.cjs --self-test
// Files: ~/.claude/usage-sessions/<id>.compact-state.json, <id>.compact-notes.md, compact-gate.log. Never fails a session.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const FORCE_PCT = 85, PREP_FRESH_MIN = 30, NAG_MIN = 10, CTX_FRESH_MIN = 15;
// ponytail: one source for the trigger: the same env var Claude Code reads.
const TRIGGER_PCT = Number(process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) || 50;
// Commands printed to the session name THIS file, wherever it is installed (~/.claude/hooks or <skill>/scripts).
const SELF = 'node "' + __filename.split(path.sep).join('/') + '"';
const DIR = process.env.COMPACT_GATE_DIR || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'usage-sessions');
const okId = (id) => /^[A-Za-z0-9_-]+$/.test(String(id || ''));
const f = (id, ext) => path.join(DIR, id + ext);
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
const write = (p, s) => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(p, s); } catch (e) { /* never break */ } };
const log = (line) => { try { fs.mkdirSync(DIR, { recursive: true }); fs.appendFileSync(path.join(DIR, 'compact-gate.log'), new Date().toISOString() + ' ' + line + '\n'); } catch (e) { /* ignore */ } };
const fresh = (iso, min, now) => { const t = Date.parse(iso || ''); return !!t && now - t <= min * 60000; };
// Skill self-improvement: each skill keeps references/LESSONS.md. A session logs its lessons under
// "## Pending" tagged [<first 8 chars of its session id>], folds them into the skill at 3, and ALWAYS before it compacts
// or hands over. So 'mark prepared' refuses while this session still has its own Pending lines in any skill.
const SKILLS = process.env.COMPACT_GATE_SKILLS || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'skills');
function pendingLessons(id, skillsDir = SKILLS) {
  const tag = '[' + String(id).slice(0, 8) + ']', out = [];
  let dirs = []; try { dirs = fs.readdirSync(skillsDir); } catch (e) { return out; }
  for (const d of dirs) {
    let txt = ''; try { txt = fs.readFileSync(path.join(skillsDir, d, 'references', 'LESSONS.md'), 'utf8'); } catch (e) { continue; }
    const sec = txt.split(/^## /m).find((x) => /^Pending\b/.test(x)) || '';
    sec.split(/\r?\n/).filter((l) => /^- /.test(l) && l.includes(tag)).forEach((l) => out.push(d + ': ' + l.slice(2, 90)));
  }
  return out;
}

function contextPct(id, now) {
  const j = readJson(f(id, '.json'));
  if (!j || !j.context_window || typeof j.context_window.used_percentage !== 'number') return null;
  return fresh(j.at, CTX_FRESH_MIN, now) ? j.context_window.used_percentage : null;
}

// After MAX_COMPACTIONS a session never compacts again: it keeps working until the trigger, then hands over to a
// successor instead of a 5th compaction. Same number as count-compactions.cjs LIMIT.
const MAX_COMPACTIONS = 4;
const compactions = (id) => Number((readJson(f(id, '.compactions.json')) || {}).count) || 0;

// Pure: should this compaction be held? -> { hold, why }
function decide({ trigger, state, ctx, now, done = 0 }) {
  if (trigger !== 'auto') return { hold: false, why: 'manual' };
  if (typeof ctx === 'number' && ctx >= FORCE_PCT) return { hold: false, why: 'force-ctx-' + ctx };
  if (done >= MAX_COMPACTIONS) return { hold: true, why: done + ' compactions: hand over to a successor, never compact again' };
  if (state && state.state === 'prepared' && fresh(state.at, PREP_FRESH_MIN, now)) return { hold: false, why: 'prepared' };
  return { hold: true, why: state && state.state === 'unsafe' ? 'unsafe: ' + (state.reason || '') : 'not prepared' };
}

// Pure: at a turn end, tell the session to prepare? -> null or the reason text
function nag({ state, ctx, now, stopHookActive, trigger = TRIGGER_PCT, done = 0 }) {
  if (stopHookActive || typeof ctx !== 'number' || ctx < trigger) return null;
  if (done < MAX_COMPACTIONS && state && state.state === 'prepared' && fresh(state.at, PREP_FRESH_MIN, now)) return null;
  if (state && fresh(state.nagAt, NAG_MIN, now)) return null;
  if (state && state.state === 'unsafe' && fresh(state.at, NAG_MIN, now)) return null;
  if (done >= MAX_COMPACTIONS) return 'Context is ' + ctx + '% and this session has been compacted ' + done + ' times: it does NOT'
    + ' compact again, it HANDS OVER (usage-limits skill section 8). If anything is running, run: ' + SELF + ' mark unsafe "<what>"'
    + ' and end the turn; you are asked again in ' + NAG_MIN + ' minutes. If nothing runs: write HANDOFF.md (goal, state, decisions,'
    + ' open items, exact next steps, files, anything running), fold your Pending skill lessons into the skills, push it, start the successor through a one-time scheduled task,'
    + ' and once it confirms it took over and told the team, say SAFE TO CLOSE.';
  return 'Context is ' + ctx + '% (compaction trigger ' + trigger + '%). Find the safe moment to compact (usage-limits skill section 7).'
    + ' If anything is running in this session (a shell task, Monitor, agent, CI wait, a merge or production step mid-way), run:'
    + ' ' + SELF + ' mark unsafe "<what>" and end the turn; you are asked again in ' + NAG_MIN + ' minutes.'
    + ' If nothing runs: PREPARE (1. list running things with ids, logs and what they feed; 2. refresh your board or ledger Now;'
    + ' 3. write down conversation-only decisions, promises and the next step; 3b. fold your Pending skill lessons'
    + ' (references/LESSONS.md of each skill you used) into the skill; 4. ' + SELF + ' notes "<next step;'
    + ' running ids; files to re-read>"), then ' + SELF + ' mark prepared, then end the turn. The automatic'
    + ' compaction runs at the next turn.';
}

const STANDARD = 'Compaction notes (compact-gate.cjs): keep every decision the user made with their words, the open items and their'
  + ' owners, the exact next step, the files and commands that matter, and anything still running (agent ids, PIDs, monitors, crons).';

function readStdin(cb) { let raw = ''; process.stdin.on('data', (c) => { raw += c; }); process.stdin.on('end', () => { let j = {}; try { j = JSON.parse(raw); } catch (e) { process.exit(0); } cb(j); }); }

function preCompact(j) {
  const id = String(j.session_id || '');
  if (!okId(id)) process.exit(0);
  const now = Date.now(), state = readJson(f(id, '.compact-state.json')), ctx = contextPct(id, now);
  const d = decide({ trigger: j.trigger, state, ctx, now, done: compactions(id) });
  log(id.slice(0, 8) + ' precompact trigger=' + j.trigger + ' ctx=' + ctx + ' ' + (d.hold ? 'HELD' : 'ALLOWED') + ' (' + d.why + ')');
  if (d.hold) {
    process.stderr.write('Compaction held by compact-gate (' + d.why + '). It goes through after: notes "<...>" then mark prepared.');
    process.exit(2);
  }
  let notes = '';
  try { notes = fs.readFileSync(f(id, '.compact-notes.md'), 'utf8').trim(); } catch (e) { /* none */ }
  write(f(id, '.compact-state.json'), JSON.stringify({ state: 'none', at: new Date(now).toISOString() }));
  process.stdout.write(STANDARD + (notes ? '\nSession notes:\n' + notes : ''));
  process.exit(0);
}

function stop(j) {
  const id = String(j.session_id || '');
  if (!okId(id)) process.exit(0);
  const now = Date.now(), state = readJson(f(id, '.compact-state.json')), ctx = contextPct(id, now);
  const reason = nag({ state, ctx, now, stopHookActive: !!j.stop_hook_active, done: compactions(id) });
  if (!reason) process.exit(0);
  write(f(id, '.compact-state.json'), JSON.stringify({ ...(state || { state: 'none' }), nagAt: new Date(now).toISOString() }));
  log(id.slice(0, 8) + ' stop ctx=' + ctx + ' NAG');
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  process.exit(0);
}

function cli(args) {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!okId(id)) { console.error('CLAUDE_CODE_SESSION_ID is not set'); process.exit(1); }
  const [cmd, a, b] = args, now = new Date().toISOString();
  if (cmd === 'mark' && a === 'prepared') {
    let notes = '';
    try { notes = fs.readFileSync(f(id, '.compact-notes.md'), 'utf8').trim(); } catch (e) { /* none */ }
    if (!notes) { console.error('compact-gate: save notes first (notes "<next step; running ids; files>")'); process.exit(1); }
    const pend = pendingLessons(id);
    if (pend.length) { console.error('compact-gate: fold your ' + pend.length + ' Pending skill lesson(s) into the skill first (skill text + CHANGELOG, then move each line to Folded):\n  ' + pend.join('\n  ')); process.exit(1); }
    write(f(id, '.compact-state.json'), JSON.stringify({ state: 'prepared', at: now }));
    console.log('compact-gate: marked prepared; the automatic compaction may run from the next turn (for ' + PREP_FRESH_MIN + ' min)');
  } else if (cmd === 'mark' && (a === 'unsafe' || a === 'safe')) {
    // 'safe' is kept for old callers: it only clears 'unsafe'; it never allows a compaction (that needs 'prepared').
    write(f(id, '.compact-state.json'), JSON.stringify({ state: a === 'unsafe' ? 'unsafe' : 'none', reason: a === 'unsafe' ? (b || '') : '', at: now }));
    console.log('compact-gate: marked ' + (a === 'unsafe' ? 'unsafe (' + (b || '') + ')' : 'not unsafe (prepare + mark prepared to allow a compaction)'));
  } else if (cmd === 'notes') {
    write(f(id, '.compact-notes.md'), String(a || '') + '\n');
    console.log('compact-gate: notes saved (' + String(a || '').length + ' chars)');
  } else if (cmd === 'status') {
    console.log(JSON.stringify({ trigger: TRIGGER_PCT, state: readJson(f(id, '.compact-state.json')), ctx: contextPct(id, Date.now()) }));
  } else { console.error('usage: notes "<text>" | mark prepared | mark unsafe "<what>" | status | --self-test'); process.exit(1); }
}

function selfTest() {
  const assert = require('assert');
  const now = Date.parse('2026-11-29T00:00:00Z'), ago = (m) => new Date(now - m * 60000).toISOString();
  const P = { state: 'prepared', at: ago(5) };
  let n = 0; const t = (c, m) => { assert.ok(c, m); n++; };
  t(decide({ trigger: 'manual', state: null, ctx: 55, now }).hold === false, 'manual never held');
  t(decide({ trigger: 'auto', state: null, ctx: 55, now }).hold === true, 'no mark = HOLD (default is hold)');
  t(decide({ trigger: 'auto', state: { state: 'none', at: ago(1) }, ctx: 55, now }).hold === true, 'safe/none = hold');
  t(decide({ trigger: 'auto', state: { state: 'unsafe', at: ago(1) }, ctx: 55, now }).hold === true, 'unsafe = hold');
  t(decide({ trigger: 'auto', state: P, ctx: 55, now }).hold === false, 'fresh prepared = allow');
  t(decide({ trigger: 'auto', state: { state: 'prepared', at: ago(PREP_FRESH_MIN + 1) }, ctx: 55, now }).hold === true, 'stale prepared = hold');
  t(decide({ trigger: 'auto', state: null, ctx: FORCE_PCT, now }).hold === false, 'forced at FORCE_PCT');
  t(nag({ state: null, ctx: 49, now, stopHookActive: false, trigger: 50 }) === null, 'below trigger = no nag');
  t(typeof nag({ state: null, ctx: 50, now, stopHookActive: false, trigger: 50 }) === 'string', 'at trigger, unprepared = nag');
  t(nag({ state: null, ctx: 60, now, stopHookActive: true, trigger: 50 }) === null, 'stop_hook_active = no nag (no loop)');
  t(nag({ state: P, ctx: 60, now, stopHookActive: false, trigger: 50 }) === null, 'prepared = no nag');
  t(nag({ state: { state: 'none', nagAt: ago(2) }, ctx: 60, now, stopHookActive: false, trigger: 50 }) === null, 'nagged recently = quiet');
  t(nag({ state: { state: 'unsafe', at: ago(2) }, ctx: 60, now, stopHookActive: false, trigger: 50 }) === null, 'just marked unsafe = quiet');
  t(typeof nag({ state: { state: 'unsafe', at: ago(NAG_MIN + 1) }, ctx: 60, now, stopHookActive: false, trigger: 50 }) === 'string', 'unsafe older than NAG_MIN = ask again');
  t(nag({ state: null, ctx: null, now, stopHookActive: false, trigger: 50 }) === null, 'no context file (headless) = no nag');
  t(decide({ trigger: 'auto', state: P, ctx: 55, now, done: MAX_COMPACTIONS }).hold === true, 'after 4 compactions, prepared still = HOLD (hand over)');
  t(decide({ trigger: 'auto', state: P, ctx: 55, now, done: MAX_COMPACTIONS - 1 }).hold === false, 'after 3 compactions, prepared = allow');
  t(/HANDS OVER/.test(nag({ state: P, ctx: 55, now, stopHookActive: false, trigger: 50, done: MAX_COMPACTIONS }) || ''), 'after 4 compactions the nag says hand over, even if prepared');
  t(!/HANDS OVER/.test(nag({ state: null, ctx: 55, now, stopHookActive: false, trigger: 50, done: 3 }) || ''), 'after 3 compactions the nag says prepare');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-skills-'));
  fs.mkdirSync(path.join(tmp, 'sk', 'references'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'sk', 'references', 'LESSONS.md'), '# L\r\n## Pending\r\n- 2026-11-30 [abcdef12] mine\r\n- 2026-11-30 [zzzzzzzz] other\r\n## Folded\r\n- 2026-11-29 [abcdef12] old\r\n');
  t(pendingLessons('abcdef1234', tmp).length === 1, 'own Pending lesson found; Folded and other sessions ignored (CRLF file)');
  t(pendingLessons('99999999xx', tmp).length === 0, 'no own Pending lesson = none');
  t(/fold your Pending skill lessons/.test(nag({ state: null, ctx: 55, now, stopHookActive: false, trigger: 50 }) || ''), 'prepare nag says fold lessons');
  t(/fold your Pending skill lessons/.test(nag({ state: P, ctx: 55, now, stopHookActive: false, trigger: 50, done: MAX_COMPACTIONS }) || ''), 'hand-over nag says fold lessons');
  console.log('compact-gate self-test ok (' + n + ' asserts)');
}

const args = process.argv.slice(2);
if (args[0] === '--self-test') selfTest();
else if (args[0] === 'stop') readStdin(stop);
else if (args.length) cli(args);
else readStdin(preCompact);
