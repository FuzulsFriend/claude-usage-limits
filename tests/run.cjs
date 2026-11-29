// Self-test for the scripts. Needs only node.   node tests/run.cjs
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');

const scripts = path.join(__dirname, '..', 'skill', 'scripts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-limits-test-'));
let pass = 0, fail = 0;
const ok = (c, name) => { if (c) pass++; else { fail++; console.log('FAIL: ' + name); } };
const run = (script, stdin, env) => spawnSync(process.execPath, [path.join(scripts, script)],
  { input: stdin, encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: dir, ...env } });

try {
  const resets = Math.floor(Date.now() / 1000) + 3600;
  const sl = {
    model: { display_name: 'Test Model' },
    session_id: 'sess_abc-123',
    rate_limits: { five_hour: { used_percentage: 96.4, resets_at: resets }, seven_day: { used_percentage: 62, resets_at: resets + 86400 } },
    context_window: { used_percentage: 55.2, context_window_size: 200000 },
    cost: { total_cost_usd: 1.234 }
  };

  // status line: output and both snapshot files
  const a = run('statusline.cjs', JSON.stringify(sl));
  ok(a.stdout === '[Test Model]  !! PAUSE 5h:96%  7d:62%  ctx:55%  $1.23', 'status line text: ' + a.stdout);
  const latest = JSON.parse(fs.readFileSync(path.join(dir, 'usage-latest.json'), 'utf8'));
  ok(latest.rate_limits.seven_day.used_percentage === 62 && latest.at, 'usage-latest.json written');
  const sess = JSON.parse(fs.readFileSync(path.join(dir, 'usage-sessions', 'sess_abc-123.json'), 'utf8'));
  ok(sess.context_window.used_percentage === 55.2, 'per-session file written');
  ok(run('statusline.cjs', 'not json').stdout === 'Claude Code', 'bad input does not break the status line');
  const hostile = run('statusline.cjs', JSON.stringify({ ...sl, session_id: '../../evil' }));
  ok(!fs.existsSync(path.join(dir, '..', 'evil.json')) && hostile.status === 0, 'hostile session id is ignored');

  // reader: human and json
  const r1 = run('read-usage.cjs', '', { CLAUDE_CODE_SESSION_ID: 'sess_abc-123' });
  ok(/5-hour: 96.4% used, resets \d{4}-\d\d-\d\d \d\d:\d\d/.test(r1.stdout), '5-hour line: ' + r1.stdout);
  ok(/weekly: 62% used/.test(r1.stdout) && /context: 55.2% of the window; compactions so far: 0/.test(r1.stdout), 'weekly and context lines');
  ok(!/STALE/.test(r1.stdout), 'fresh file is not stale');
  const r2 = JSON.parse(spawnSync(process.execPath, [path.join(scripts, 'read-usage.cjs'), '--json'],
    { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: 'sess_abc-123' } }).stdout);
  ok(r2.account.five_hour.used_percentage === 96.4 && r2.context.used_percentage === 55.2, 'json output');

  // reader: stale and missing
  latest.at = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  fs.writeFileSync(path.join(dir, 'usage-latest.json'), JSON.stringify(latest));
  ok(/STALE/.test(run('read-usage.cjs', '', {}).stdout), 'old file is flagged STALE');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-limits-empty-'));
  const r3 = run('read-usage.cjs', '', { CLAUDE_CONFIG_DIR: empty });
  ok(/no usage-latest.json/.test(r3.stdout) && /Do not guess/.test(r3.stdout), 'missing file is reported, not guessed');
  fs.rmSync(empty, { recursive: true, force: true });

  // compaction hook: counts, and escalates from the 4th compaction (a fresh session instead of a 5th)
  const hook = () => JSON.parse(run('count-compactions.cjs', JSON.stringify({ session_id: 'sess_abc-123', source: 'compact' })).stdout);
  let out;
  for (let i = 1; i <= 3; i++) out = hook();
  ok(/compacted 3 times/.test(out.hookSpecificOutput.additionalContext) && !out.systemMessage, 'three compactions: counted, no escalation');
  out = hook();
  ok(/compacted 4 times/.test(out.hookSpecificOutput.additionalContext) && /fresh session/.test(out.systemMessage) && /fifth|5th/.test(out.hookSpecificOutput.additionalContext), 'fourth compaction escalates: hand over, never a 5th');
  out = hook();
  ok(run('count-compactions.cjs', JSON.stringify({ session_id: 'sess_abc-123', source: 'startup' })).stdout === '', 'non-compact start is ignored');
  const counted = JSON.parse(fs.readFileSync(path.join(dir, 'usage-sessions', 'sess_abc-123.compactions.json'), 'utf8'));
  ok(counted.count === 5, 'count file says 5');
  ok(/compactions so far: 5/.test(run('read-usage.cjs', '', { CLAUDE_CODE_SESSION_ID: 'sess_abc-123' }).stdout), 'reader shows the compaction count');

  // compact gate v2: held by default, allowed only when prepared (or forced), manual never held, stop hook nags
  const gdir = path.join(dir, 'usage-sessions');
  const genv = (env) => ({ ...process.env, CLAUDE_CONFIG_DIR: dir, COMPACT_GATE_DIR: gdir, ...env });
  const gate = (payload, args) => spawnSync(process.execPath, [path.join(scripts, 'compact-gate.cjs'), ...(args || [])],
    { input: JSON.stringify(payload), encoding: 'utf8', env: genv({}) });
  const gcli = (args, id) => spawnSync(process.execPath, [path.join(scripts, 'compact-gate.cjs'), ...args],
    { encoding: 'utf8', env: genv({ CLAUDE_CODE_SESSION_ID: id }) });
  const ctxFile = (id, pct) => fs.writeFileSync(path.join(gdir, id + '.json'), JSON.stringify({ at: new Date().toISOString(), context_window: { used_percentage: pct } }));
  const gid = 'gate_sess-1', gstate = path.join(gdir, gid + '.compact-state.json');
  ok(gate({ session_id: gid, trigger: 'auto' }).status === 2, 'no mark: an automatic compaction is held by default (exit 2)');
  gcli(['mark', 'unsafe', 'two agents running'], gid);
  const held = gate({ session_id: gid, trigger: 'auto' });
  ok(held.status === 2 && /held by compact-gate/.test(held.stderr) && /two agents running/.test(held.stderr), 'unsafe: held, with the reason');
  ok(gate({ session_id: gid, trigger: 'manual' }).status === 0, 'manual compaction is never held');
  gcli(['mark', 'safe'], gid);
  ok(gate({ session_id: gid, trigger: 'auto' }).status === 2, 'mark safe only clears unsafe: still held');
  ok(gcli(['mark', 'prepared'], gid).status === 1, 'mark prepared is refused without notes');
  gcli(['notes', 'ledger at ./LEDGER.md, next: merge piece 3'], gid);
  ok(gcli(['mark', 'prepared'], gid).status === 0, 'mark prepared works once notes exist');
  const allowed = gate({ session_id: gid, trigger: 'auto' });
  ok(allowed.status === 0 && allowed.stdout.includes('ledger at ./LEDGER.md'), 'prepared: allowed, and the notes are printed');
  ok(gate({ session_id: gid, trigger: 'auto' }).status === 2, 'the mark is reset after a compaction: prepare again');
  gcli(['mark', 'prepared'], gid);
  const st = JSON.parse(fs.readFileSync(gstate, 'utf8'));
  st.at = new Date(Date.now() - 31 * 60000).toISOString();
  fs.writeFileSync(gstate, JSON.stringify(st));
  ok(gate({ session_id: gid, trigger: 'auto' }).status === 2, 'a prepared mark older than 30 minutes is stale: held');
  ctxFile(gid, 86);
  ok(gate({ session_id: gid, trigger: 'auto' }).status === 0, 'forced through at 85% context (the file the status line writes)');
  // Stop hook: asks once, from the trigger, and stays quiet afterwards
  const sid = 'gate_sess-2';
  ctxFile(sid, 40);
  ok(gate({ session_id: sid }, ['stop']).stdout === '', 'stop hook: quiet below the trigger');
  ctxFile(sid, 55);
  const nag = gate({ session_id: sid }, ['stop']);
  ok(/"decision":"block"/.test(nag.stdout) && /PREPARE/.test(nag.stdout) && /mark prepared/.test(nag.stdout), 'stop hook: from the trigger, asks the session to prepare');
  ok(gate({ session_id: sid }, ['stop']).stdout === '', 'stop hook: asks at most every 10 minutes');
  const selfTest = spawnSync(process.execPath, [path.join(scripts, 'compact-gate.cjs'), '--self-test'], { encoding: 'utf8' });
  ok(selfTest.status === 0 && selfTest.stdout.includes('self-test ok (19 asserts)'), 'compact-gate --self-test passes: ' + selfTest.stdout);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('usage-limits scripts: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
