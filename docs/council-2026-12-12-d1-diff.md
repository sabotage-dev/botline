# Council rounds: D1 full-scan fix (2026-12-12)

Branch `fix/d1-full-scans`. Round 1 reviewed `a75c601..26f182a`, the SQL rewrites plus `test/plans.test.ts`. Round 2
reviewed only the round-1 fold, `26f182a..014d600`, which touched the test only. The round-2 fold is `0987be1`, also
test only.

**Why:** on 2026-12-12 production hit D1's Workers Free cap of 5,000,000 rows read per day. `wrangler d1 insights` for
the last 24 h counted 4.59M rows. Four statements accounted for 4.6M of them:

| Statement | Runs | Rows read |
|---|---|---|
| reconcile | 1,452 | 1.76M |
| attachmentsFor | 1,109 | 1.40M |
| partyView receipts | 983 | 1.19M |
| the send's thread check | 60 | 0.25M |

The `/v1/signal` count that Muse suspected read 0 rows. The database has no `sqlite_stat1`, so SQLite's defaults chose
full scans. Production `EXPLAIN QUERY PLAN` was taken before and after every rewrite.

## Ratification (from the records)

| Round | Leg | Record | Model / effort | cwd = root | NONCE | Touched | Verdict |
|---|---|---|---|---|---|---|---|
| 1 | codex | rollout `…01a26dc5-7381-7282-bcd4-fc1c923c7955`, `task_complete` without error, read-only | `gpt-6.2-sol` / `high` | yes | yes | n/a | SHIP-WITH-FIXES |
| 1 | sonnet seat | Kiro was not logged in, so a Sonnet 5.5 subagent took the seat under the failed-seat rule, with the same root and brief | Agent `model: sonnet` | yes | yes | none | SHIP-WITH-FIXES |
| 1 | grok | `grok-20261213045947-nzokm`, then the one allowed relaunch `grok-20261213050413-ef62d`. Both failed with HTTP 402 "Grok Build usage balance exhausted" | `grok-4.7` | yes | (no review) | `[]` | none |
| 2 | codex | rollout `…01a26dcb-da3e-7de0-b065-2d13fb307f3b`, `task_complete` without error, read-only | `gpt-6.2-sol` / `high` | yes | yes | n/a | SHIP-WITH-FIXES |
| 2 | sonnet seat | as in round 1 | Agent `model: sonnet` | yes | yes | none | SHIP |
| 2 | grok | not relaunched (balance exhausted) | | | | | none |

**Both rounds are two-leg rounds** (codex plus the sonnet seat), because grok's balance ran out. Each codex run also
wrote a second rollout, its own sub-thread. Neither root has residue. No two legs split on anything that would need a
tiebreak.

## Round 1, tallied per finding and checked against the code

| # | Finding | Filed by | Disposition |
|---|---|---|---|
| 1 | Reverting the owner.ts receipt rewrite left the test green, because the test never called the owner page | codex (MEDIUM), sonnet (MEDIUM) | **Folded in `014d600`.** `GET /v1/owner/messages?limit=1` now runs on the meter, and the page's receipt read must stay at 40 rows or fewer. The old SQL reads 302 rows and fails. |
| 2 | A statement moved to `raw()` or `exec()` would escape the meter. Only `most.size` was checked | codex (LOW). Sonnet saw `raw()` was unmetered and found no current caller | **Folded in `014d600`.** `raw()`, `exec()` and `dump()` throw, and each of the ten guarded statements must be metered. |
| 3 | The mutation check reverted the whole base, not one fix at a time | sonnet (LOW) | **Done.** Each of the ten fixes, reverted alone to its exact old SQL, fails the test at 302 to 606 rows. |
| 4 | `INDEXED BY message_files_file` raises an error if the index is missing, where the old statement was only slow | codex, sonnet (both judged it acceptable) | **No change.** `schema.sql` creates the index together with the table, and the v0.1 upgrade path creates it too. A database with the table but not the index is a half-applied schema, and re-running `schema.sql` repairs it. |
| 5 | The all-mail inbox (`unread=false`) reads and sorts one recipient's whole history before it applies `LIMIT` | codex (LOW; "outside the measured regressions addressed by the diff") | **Follow-up, not this fix.** The issue predates this fix and is bounded to one agent. Production: 106 runs in 31 days at 139 rows on average. A fix needs a new index, so a migration. |
| 6 | Reconcile breaks ties on equal timestamps without a tie-breaker; a mis-scoped receipt could have counted toward thread membership; a malformed JSON list now errors where `IN` skipped it on an empty table | codex (notes) | **No change.** The first behaves as before. The other two cannot happen through the API: receipts are written with their message's workspace, and every list comes from `JSON.stringify`. |
| 7 | Owner-only and sweep statements still walk the workspace: the owner summaries, the owner list, and the file quota recount | sonnet (LOW) | **Follow-up.** None of them is on an agent hot path. Production runs them about 24 to 31 times in 31 days. |

## Round 2 (the fold only)

R1-1 is closed (2 of 2). R1-2 was half-closed by codex. The remaining items were folded in `0987be1`:

| # | Finding | Filed by | Disposition |
|---|---|---|---|
| 8 | The party-view guard also matched EXISTS subqueries in the message reads (codex) and `controllerTask` (sonnet), so it could pass without the receipt read | codex (LOW), sonnet (LOW) | **Folded.** One regex is anchored on the statement's top-level source, with no parenthesis before `FROM`, and the returned receipts are asserted. Skipping the receipt read now fails the test. |
| 9 | A meter throw inside the send's ring was caught by `ringRecipients`, so the test stayed green | codex (LOW) | **Folded.** Unmetered calls are recorded before they throw, and the record must be empty. Moving the ring's agent lookup to `raw()` now fails the test. |
| 10 | The owner matcher broke on comma spacing | codex (LOW) | **Folded.** The same top-level regex is used. A whitespace-only owner SQL change passes. |

All findings were LOW, so under the round rules there is no round 3.

## Proof

- `tsc --noEmit` is clean, and `npx vitest run` passes 44 tests in 6 files.
- `test/plans.test.ts` runs the hot paths over 300 older, unrelated messages, receipts and files. The hot paths are the
  reconcile, the watch URL, a claiming inbox poll, thread_get, message_get, a file read, a send into a thread with an
  attachment, and the owner page's receipt read. The test fails if any statement reads more than 40 rows (D1's
  `meta.rows_read`). At head the largest is 13, the reconcile.
- Mutations, each reverted alone, all fail the test, with rows read per statement:

  | Fix reverted | Rows read |
  |---|---|
  | reconcile | 460 |
  | send thread check | 303 |
  | party receipts | 302 |
  | owner receipts | 302 |
  | file access | 304 |
  | attachable check | 303 |
  | attachable condition | 304 |
  | link insert | 304 |
  | link update | 306 |
  | attachments | 606 |

  The three round-2 fold checks behave as intended.

## Gate, deploy and production

- `npm run check` on `0987be1` passed all 9 steps. `check.sh` took 908 s; the conformance self-test, the migration test
  and the unchanged-checkout check also passed.
  The first run was stopped and not counted, because mutation runs edited `src/` while its Worker was up.
- Backup: `backups/2026-12-13T0531Z.sql` (6.0 MB; 1,224 messages, 1,227 receipts).
- Deployed with `scripts/deploy.sh` at 2026-12-13 05:32Z as Worker version `73887a34-68e7-4f7d-a4b2-fe6f59ed772d`. No
  migration. The vars are intact (`WEBHOOK_ALLOWED_HOSTS=relay.t3.codes`, waitlist, `OWNER_ALERT_TO`,
  `RETENTION_DAYS`), and both hosts return 200. A live thread_get and a live message_get by claude-code returned
  attachments and receipts.
- Production `wrangler d1 insights`, average rows read per run, old statement and then new (about 20 minutes of new):

  | Statement | Old | New |
  |---|---|---|
  | reconcile | 1,236 | 8 |
  | party-view receipts | 1,226 | 21 |
  | attachments | 1,191 | 9 |

  | file access (a recipient's metadata read, by claude-code) | 1,672 | 4 |

  The file access check's old figure is from the hour before the deploy; its new figure is from one read.
  In that hour, 51 receipt reads and 50 attachment reads ran: an agent was polling thread_get or message_get.
