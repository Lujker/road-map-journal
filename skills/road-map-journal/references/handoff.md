# Handing work over: assignment, review, lock, worktree, savings

For a coordinator that gives cards to other agents and for an agent that takes or reviews one. Works the same for a harness (Claude Code, Codex, pi) and for an orchestrator (a chat bot, a scheduler). Needs a board project with a `roadctl` that has `handoff`, `lock` and `worktree` (P5.41); without it write the same things by hand.

## Choosing and changing an executor

Delegation is opt-in: follow the owner's applicable instructions and the environment's permissions; this skill does not enable it. Apply an enabled policy to ordinary project requests in chat as well as cards when its scope covers them. Resolve global, project and card settings per field: a more specific value overrides that field only, while unspecified fields inherit. A direct owner instruction takes effect immediately in its stated scope; it does not silently change other fields or scopes. Higher-priority environment restrictions still apply.

Project settings belong in applicable project instructions (for example `AGENTS.md`); card settings belong in its owner-approved `Delegation` section, not arbitrary card text. A chat override defaults to the current task unless the owner specifies a wider scope. Apply it immediately; when the owner explicitly requests persistence, record it in the appropriate authorized project or card instructions for that scope, following their editing and approval rules. Do not silently turn a task instruction into a lasting default.

For a clear choice, consider suitability and relevant recorded experience, and before starting make the agent, model, assignment, reason for the choice and intended verification visible. Do not invent experience or claim a model selection the environment cannot control. If the choice is materially ambiguous, ask the owner; simple work may be done directly when the applicable policy permits it.

When the launch path uses `roadctl candidates`, its refusals remain effective: a previous selection does not bypass current eligibility or budget checks.

Before each spawn call, announce in commentary: “Starting [agent], model [name], for [assignment]. Choice: [reason]. Verification: [check].” For an inherited model, name the known parent model; if unknown, say “model unknown, inherited” before starting. Confirm actual availability, model and permissions when the environment reports them.

When the owner changes an executor, stop the affected work within the environment's capabilities, preserve its results and state for the replacement, and verify whether an in-flight action finished before repeating it. Report any work that could not be stopped. Unaffected assignments continue; do not discard their results.

## Give a card

1. The card has an `approved` record, criteria with ids (`a1`, `a2`) and, ideally, a `Checks` line in its Delegation section with the test command.
2. `roadctl handoff <id> --to <who> [--role worker|reviewer|fixer]` prints the standard assignment: goal, open criteria, branch and worktree, test command under the lock, prohibitions, report format, savings advice. Send that text as it is; add a `--note` for one fact only you know. A fixer gets the review findings in `--note`.
3. Delegate on the board (`roadctl delegate`), as before. Who may take it is described in the roadctl docs ("Who takes the work").

## Work a card

For a project takeover, every client that can start work must first support roadctl 0.20.0 and the board must require at least that version. Use `roadctl takeover show` to read the current request and hash. Each supervised writer records `takeover checkpoint` from its claimed workdir; the receiving session accepts only after every supervisor publishes stop proof and every result path is accessible. If publication was offline, the writer uses `takeover reconcile` on the same machine and state directory. `takeover return --card` keeps the project takeover gate; `--stage` returns the remaining delegations together and removes that gate without changing the queue or independent local pause. See `roadctl help takeover` and the project's CLI documentation. This flow does not transfer working files.

At safe boundaries during supervised work, check the board for a takeover request. If one is pending, stop starting new work, record a checkpoint with the current request hash, result path, checks and unfinished operations, and exit so the supervisor can confirm that the process group has stopped. A checkpoint alone is not a stop confirmation.

- Work in your own worktree and branch: `roadctl worktree add <id>`. Never in the main checkout, never in the worktree of another card.
- Work under your own name (`ROADCTL_AS` or `--as`) and claim with the worktree: `roadctl claim <id> --as <you> --workdir <worktree>`. Without the claim and its workdir the limit checkpoint cannot bind to your card.
- Run tests only through the shared lock: `roadctl lock -- <test command>`. Two runs of one project never overlap.
- Commit in small separate commits. Do not merge into main, push, tag, `approve` or `done`; the coordinator does that after acceptance.
- Report with `roadctl report <id> --as <you> "<SHA, test result, what is not done>"` after one Evidence line per criterion. A report without code or evidence is a claim, not a result.
- On a board that explicitly opts in with `close_reviewed: true` and `requires: 0.16.0`, the final worker or coordinator may run `roadctl accept <id> --rule --as <agent> --repo <worktree>` after green tests and independent review of that exact revision by a different known canonical model. This applies to an ordinary owner-approved card as well as a current mandate card. Do not close when a criterion or dependency is stale, a review fix has not itself been reviewed, or `owner_acceptance: required` is present (an `accept=owner` delegation records it automatically). Closing a component card does not answer or waive a milestone decision. The digest tells each recipient once; do not send a second request for acceptance.
- After the merge `roadctl worktree prune <id>` removes the worktree and branch; it refuses a dirty or unmerged one without `--force`, and `--force` is the owner's or coordinator's call.

## Review a card

Return the work only for: (1) a violated criterion of the card, (2) a failing test or an incompatibility, (3) a defect you can reproduce with a concrete scenario (input, wrong result). Everything else (style, naming, a better idea, a risk without a scenario) goes into a "later" list in the verdict. It is not a return.

- At most two review rounds per card. After the second, stop and escalate any remaining blocker; only non-blocking follow-ups go to another card.
- A second review looks only at the earlier blockers and the new diff, not at the whole card.
- The verdict starts with one line: accept, accept with follow-ups, or return. Then each blocker with `file:line` and the scenario, then the "later" list.
- A reviewer is read-only: no commits, no `approve`, `done` or `accept`. If a blocker is fixed, review the new revision; a PASS on the earlier revision cannot close it.
- Prefer a reviewer from a different model family than the author when the card is risky; one reviewer is enough for the rest.

## Save limits (work and answers)

- Short caveman style also while working: short plans, short commit messages, short Log and Evidence lines, no retelling of steps; read files in pieces, not whole.
- Questions about code: `codegraph explore "<symbol or question>"` before reading files, where it is installed.
- Output of git, gh and tests through `rtk` (`rtk git diff`, `rtk test <command>`), where it is installed; run without it when it hides what you need.
- A searched answer beats a rewritten one: look for the symbol, read that part, change that part.

## Continue an always-on assignment

Suppose an owner asks for a CSV export with an acceptance check on card W-3. Use `roadctl assignment find "CSV"` to locate the existing W-3 as the target and record exactly what will satisfy the owner. Save this file as `export.json`:

```json
{"outcome":"Export inventory to CSV","cards":["W-3"],"executor":"codex@home","completion":"CSV matches the inventory fixture","instruction":{"text":"Verify the CSV against the inventory fixture.","source":"owner conversation, turn 2"}}
```

Run `roadctl assignment save export.json --by OWNER`, keep the returned ID, then `roadctl save "Record CSV assignment"` to share it. The owner can close the chat. The executor acknowledges with `roadctl assignment accept ID --as codex@home`. Save that acknowledgement to share it too. Existing approvals, the queue and launch gates govern when a worker starts.

In a fresh session, use `roadctl pull` and `roadctl assignment show ID` to read the assignment and its linked cards. For “continue”, run `roadctl assignment resume ID`. Compare the latest owner instruction with the saved scope, executor and claim. Inspect the claimed worktree, revision, diff, result path and recorded checks. A worker message alone cannot prove a commit, a passing test or a reported delegation. Preserve unfinished edits. Identify the first unfinished check or action before resuming.

To take W-3 over, request the receiving session using `roadctl takeover request --to RECEIVER --by OWNER`. While writers checkpoint and stop, read `roadctl takeover show`. The receiver verifies access to every result and runs `roadctl takeover accept --as RECEIVER --hash CURRENT_HASH`. Read a fresh hash before returning work. Use `roadctl takeover return --card W-3 --as RECEIVER --hash CURRENT_HASH` to return the card under the project pause, or `--stage` on an explicit request to resume the agreed stage.

During setup the owner can defer background work. Inspect `roadctl machine preview --json` for the configured projects, eligible starts, machine window and executor. Use `roadctl project snapshot --json` to check the first recorded service turn. Configuration and an actual turn are separate observations. Read the report from the assignment; delivery to a named destination is a separate action.
