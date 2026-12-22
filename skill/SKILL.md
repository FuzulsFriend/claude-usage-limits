---
name: usage-limits
description: Track Claude usage limits (the 5-hour limit where the plan has one, the weekly limit, and THIS session's context window) during any substantial or long-running work, plan phases to fit what is left, stop at a clean boundary near a limit, arm an automatic resume after a reset, tell the user when the session's context reaches 50, 60 and 70% and whether that moment is a safe point to compact, and after 4 compactions of one session (context at 30-50%, never a 5th) hand over to a fresh session with a HANDOFF.md and a copy-paste start prompt. Use at the start of any multi-step task, before spawning agents or workflows, between phases, and whenever a session will run unattended or through a reset. Triggers include "watch the limits", "usage", "weekly limit", "session limit", "context window", "when should I compact", "compact", "pause until reset", "resume after reset", "continue automatically".
---

# Usage limits: plan, pace, stop clean, resume on time, compact at the right moment

Every session tracks its own usage: the account limits (5-hour where the plan has one, weekly) and its own context window. The user should never have to tell you the numbers.

Paths use `<skill>` for the folder this skill lives in (for example `~/.claude/skills/usage-limits`) and `<config>` for the Claude config folder (`$CLAUDE_CONFIG_DIR`, else `~/.claude`).

## 0. One-time setup (the numbers have to come from somewhere)

Claude Code hands rate-limit and context numbers to the status line, not to the model. This skill ships a status line script that saves them to small files, and a hook that counts compactions and a hook pair that holds an automatic compaction until the session has prepared for it. Without them, say so once and pace conservatively; never guess numbers. See the repo README for the exact `settings.json` snippet (`<skill>/settings.example.json`). In short:

- `statusLine` runs `node <skill>/scripts/statusline.cjs`;
- a `SessionStart` hook with matcher `compact` runs `node <skill>/scripts/count-compactions.cjs`;
- a `PreCompact` hook runs `node <skill>/scripts/compact-gate.cjs` and a `Stop` hook runs `node <skill>/scripts/compact-gate.cjs stop` (section 7);
- `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` is `"50"`, so Claude Code tries an automatic compaction from 50% of the window.

## 1. Read the numbers

```bash
node <skill>/scripts/read-usage.cjs          # short human-readable block
node <skill>/scripts/read-usage.cjs --json   # the same, machine-readable
```

It reads `<config>/usage-latest.json`, written by the status line from `rate_limits.five_hour` and `rate_limits.seven_day` (`used_percentage`, `resets_at` in unix seconds), and prints reset times in the machine's local time zone.

- `at` is when the file was written. The file refreshes ONLY while some session is mid-turn. When idle it goes stale: the reader flags anything older than 15 minutes.
- A missing `five_hour` block right after a reset is normal, and some plans have no 5-hour limit at all: then pace on the weekly limit and the context window only, and skip every 5-hour rule below.
- If the file does not exist on this machine (cloud session, another PC), say so once and pace conservatively; never guess numbers.

## 2. Plan with them (before any substantial task)

- Estimate the task's cost first. If it will not fit before `resets_at`, say so and propose doing it, or its heavy phase, after the reset. Finish a clean phase boundary first.
- The user sets the weekly stop line (for example 98%, and no production change above 97%). Runs on API credits do not count against the account limits, so near the line agent work can move to credits if the user has them; that is a deliberate, logged choice.
- Multi-agent work costs several times a single chat; say so before starting one.

## 3. Run with them

- One workflow per phase (plan, build, review); re-read the numbers between phases.
- **Spend order:** Spend the budget that expires first. Example: a one-time limit reset that expires in a few days = the subscription first at full speed, API credits saved. In the normal order, work that can leave the subscription goes first to a worker with its own budget (if you have one), then to API credits. A session does not do a job that worker can carry.
- Cap concurrent strongest-model agents at about 3; use a mid-size or small model for mechanical and build work.
- During a long run, a recurring scheduled job every 15-20 minutes keeps the reading fresh (delete it when done).
- Persist plans and findings to files as you go. A dead agent (limit hit) never counts as a pass in a gate.
- **The advisor: a cheaper main model, a stronger model only at hard moments** (experimental; see Claude Code's advisor documentation). The main model calls the advisor at decision points (before choosing an approach, on a recurring error, before declaring done); the advisor reads the whole conversation and returns guidance. Advisor tokens bill at the advisor's rates and count toward the plan's usage limits, but because it runs only at decision points, "mid-size main plus strong advisor" typically costs less than the strong model throughout.
  - Use it for long multi-step work where most turns are routine: builders and fix rounds, long sessions that today run the strongest model only for the hard parts.
  - Skip it for short or mechanical work (verify runners, merges, lookups) and where every turn needs the strongest model (high-risk reviewers).
  - Turn it on per session or per run, not globally: `claude --advisor <model>` or `/advisor <model>` (also works in `-p`). `/advisor` saves `advisorModel` in user settings, and subagents inherit it, so a global setting adds advisor calls to every cheap mechanical agent. Off: `/advisor off`.
  - Pairing rule: the advisor ranks at or above the main model, and a strongest-tier main model accepts only an equal advisor, so it saves nothing there. Model names and versions change; check your Claude Code version's `/advisor` help for what pairs.
  - Each advisor call re-reads the whole transcript uncached, so on a very long session ask it to consult sparingly.

## 4. Stop clean (90-95% of the 5-hour limit)

- Let the step in hand finish, then stop. Never stop mid-way through a money, database or merge step: if the remaining budget cannot finish such a step, do not start it.
- Write a resume note (what is done, what is next, exact commands) to a handoff file before going idle.

## 5. Resume on time

- Before going idle for a reset, schedule the wake-up one minute after `resets_at` (local time), with a prompt that says exactly what to resume, and tell the user when it fires. "I'll resume after the reset" without a scheduled wake-up means nothing resumes.
- **What to schedule it with, most to least reliable:**
  1. An operating-system one-time task (Windows Task Scheduler `schtasks /SC ONCE`, macOS launchd or `at`, Linux `at` or a systemd timer) that starts a fresh Claude session with a prompt file. It does not depend on any session being alive. Test it once end to end before you rely on it, and delete the task after it runs.
  2. An in-session scheduler (Claude Code's `CronCreate`) only while the user is active: it fires only while the session is idle, lives only in that session, and can silently not fire. Set its time from `date` plus an offset, never typed.
  3. Never `sleep` timers in a background shell: Claude Code stops idle background shells under memory pressure.
- Never state a resume time as certain unless an OS task backs it.

## 6. Report

When you pause or resume, tell the user in one line: the two percentages, the reset time in their local time, and what will happen next. Example:

> Weekly 47%, 5-hour 94%, resets 17:40. Finishing the step in hand, then pausing. A one-time task is set for 17:41 to resume from `HANDOFF.md`.

## 7. This session's context window: when to compact

The context window is per session (unlike the account limits). The status line writes it for each session to `<config>/usage-sessions/$CLAUDE_CODE_SESSION_ID.json`, and `read-usage.cjs` reads it for you.

- `context_window.used_percentage` (and `context_window_size`, `total_input_tokens`); `at` is when it was written. It refreshes when the status line redraws, so read it after a turn's work, not before the first reply. No file (another machine, an older status line): say so once and judge by the conversation's length.
- Read it whenever you read the account numbers (start of a task, between phases, before a report).
- **Automatic compaction v2: wait for a safe and prepared moment.** The trigger is `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` in settings (default 50, as in `settings.example.json`) and the hard limit is `FORCE_PCT` in `scripts/compact-gate.cjs` (default 85). Those two places hold the values: change them there. `scripts/compact-gate.cjs` decides WHEN. The context percentage comes from the status line's per-session file (`usage-sessions/<id>.json`), so the status line must be set up.
  - **PreCompact hook:** an automatic compaction is HELD by default. It goes through only when the session ran `mark prepared` in the last 30 minutes, or once the context reaches the hard limit. A manual `/compact` is never held. When it goes through, it prints the session's notes into the summary and resets the mark, so the next compaction needs a fresh preparation.
  - **Stop hook (`compact-gate.cjs stop`):** at the end of a turn, from the trigger and while not prepared, it keeps the session going once (at most every 10 minutes) with the instruction to find the safe moment. Headless `claude -p` runs have no context file, so they are never asked.
  - **What the session does when asked:** if anything runs (a shell task, a monitor, an agent, a CI wait, a merge or production step mid-way), `node <skill>/scripts/compact-gate.cjs mark unsafe "<what>"` and end the turn; it is asked again in 10 minutes. If nothing runs, PREPARE (the 5 steps below), then `node <skill>/scripts/compact-gate.cjs notes "<next step; running ids; files to re-read>"`, then `node <skill>/scripts/compact-gate.cjs mark prepared` (refused without notes), then end the turn. The compaction runs at the next turn.
  - Before you start agents, a merge, an apply or a production step: `mark unsafe "<what is running>"`. (`mark safe` only clears that; it never allows a compaction.)
  - Tested: a hook exit code 2 blocks the compaction ("Compaction blocked by PreCompact hook") and the session carries on; a token in the notes appeared in the summary. Self-test: `node <skill>/scripts/compact-gate.cjs --self-test` (19 asserts; red on the old "hold only when unsafe" rule and on a gate without the hand-over rule). Decisions are logged in `<config>/usage-sessions/compact-gate.log`. Settings and hooks load at session start, so a running session gets a change only after a restart. After 4 compactions the gate holds every automatic compaction (only the hard limit passes) and the Stop hook tells the session to hand over to a successor instead of preparing (section 8).
  - The user no longer needs to type `/compact`. Section 8 still counts these compactions.
- **Never wait for a full window.** When the window is full, the work gets worse. With the gate, the session prepares itself from the trigger and the compaction happens on its own. Without the gate, a session cannot run `/compact` on itself: say "safe to /compact now" to the user, and the user types it.
- **Heads-up:** when the session's context first passes the trigger, give the user ONE short heads-up (never repeat it): the percentage, and whether NOW is a safe moment to compact (with the gate: whether the session is prepared).
- **Safe to compact now** means: none of your agents, panels or reviewers is running or about to report; no CI result is about to drive a merge or an apply in the next minutes; no production, database or money step is mid-way; and everything in flight is written to files (ledger, board, plan, handoff), because a compaction keeps only a summary and reports arriving during it can be lost.
- If it is safe (with the gate, prepare and mark prepared, and it compacts by itself; without the gate): "This session's context is at 60%. This is a safe point to compact: nothing is running. I recommend /compact now." If it is not: say what is still running and that you will say when the window opens, then do.
- **A missed safe point:** compact at the very next safe point; a fresh session from a written handoff after 4 compactions (section 8) or on the user's word.
- **Relaying for other sessions** (a lead passing department alerts to the user): relay only a checkpoint with its number read from that session's context file ("context 60% (file), safe"). "Safe to compact" alone only means a window is open, not that a compaction is needed; a guessed percentage from a session with no file is not a checkpoint either. Without a number, ask the session first. **Never tell the user another session is safe to compact from an earlier report:** a relayed "safe" went stale and a task was running when the compaction came. Right before you say it, ask that session for a fresh SAFE-NOW answer: no shell task, agent, monitor or CI wait running in it, its state written down, and its context % from its file. Relay only that answer, with its time; if the session does not answer, say you could not confirm.
- **PREPARE before saying "safe to compact".** A compaction keeps only a summary, and things can get lost in the middle, so the session writes down everything it would need to carry on, in this order, before it says the word "safe":
  1. **Running things:** every background task, monitor, agent, driver or CI wait, each with its id or pid, its output or log file, and what its result feeds. If one is still running, the session is NOT safe, unless it is a pure watcher that only reports, and you say so.
  2. **Board or ledger "Now":** refresh it so it matches reality: what runs, what is paused and how it resumes, what is next.
  3. **Conversation-only facts:** decisions, open questions, promises made to the user or another session, and the exact next step.
  4. **The compaction notes:** `node <skill>/scripts/compact-gate.cjs notes "<next step; running ids; files to re-read>"`, then `mark prepared`, which lets the automatic compaction through at the next turn.
  5. Only then say "safe to compact", with the time and the context % from the file.

## 8. Compaction count: a fresh session after 4

A SessionStart hook (matcher `compact`, `scripts/count-compactions.cjs`) counts every compaction of this session in `<config>/usage-sessions/$CLAUDE_CODE_SESSION_ID.compactions.json` and reports the count after each one. No hook: count the compaction summaries in your context; seed the file with the true number if it started late.

- **4 compactions, with the context at 30-50%: never compact a 5th time** (the hook also shows the user a notice), or earlier when the session is bloated at a clean boundary: recommend a fresh session.
  1. Write a `HANDOFF.md` that a session knowing nothing can continue from: goal, state, decisions and reasons, open items and owners, exact next steps, key files and commands, anything still running.
  2. Write ONE start line: `Read <path>/HANDOFF.md in full, then continue from its "Next steps". <role>.`
  3. Either give the user the start line to paste into a new session, or (unattended work) start the successor yourself through a ONE-TIME OS scheduled task, never as a child process of this session: a session launched from inside another saves no transcript and cannot be resumed. The lead-loop skill describes this self-replicating handover in full.
  4. When the new session confirms it took over, tell the user "SAFE TO CLOSE" with a checklist (state pushed, nothing left scheduled, no child runs).
  5. On the user's OK, the new session closes the old one by its PID, without killing the process tree.

## 9. The skill improves itself: log lessons, fold every 3, and always before a compaction or a handover

This skill gets better from real work through a lessons log, `references/LESSONS.md` (next to this file; create it from the template below if it is missing). A lesson is a decision the user made, a correction of how the work runs, or a step that failed or took too long where the better way is now known.

- **Log it the same turn.** Add ONE line under `## Pending`: `- <YYYY-MM-DD HH:MM> [<first 8 chars of the session id>] <what happened> -> <the rule change>`. Quote the user's words when they gave them. Generalize; no rule for one incident only.
- **Fold at 3.** When Pending reaches 3 lines (from any session), the next thing you do is fold them into this skill: edit the text (and scripts, with their tests), add a dated line to `references/CHANGELOG.md`, and move the 3 lines under `## Folded` with the date. Then carry on.
- **Fold before a compaction or a handover, even with 1 or 2 lines.** Before the context is compacted or work passes to a successor session, fold every Pending line this session logged.
- A change the user asks for directly is made at once, not queued. The compact gate (`scripts/compact-gate.cjs`) enforces the last fold: `mark prepared` refuses while this session has its own Pending lines in any skill (found by the session tag).

Template for `references/LESSONS.md`: a header line, `## Pending`, `## Folded`.
