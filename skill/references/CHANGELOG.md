# usage-limits changelog

- 2026-12-22 Spend order (the budget that expires first; then a worker with its own budget, then API credits). The compaction section names where the trigger and the hard limit live, with their defaults, and repeats no other number.

- 2026-12-01 The hand-over window after 4 compactions moved from 50-70% to 30-50% context: a session that has been compacted 4 times hands over to a fresh session at the first safe point from 30%, and by 50% at the latest, never a 5th compaction.
- 2026-11-30 Skills improve themselves. Section 9 added (log lessons in references/LESSONS.md, fold at 3, fold before compaction or handover); compact-gate mark prepared refuses while the session has own Pending lessons (self-test 19 -> 23 asserts).
