# Long-running work

Read this when work spans several items, agents or sessions, has a budget, or the owner authorizes a track or continuous mode. These rules were moved here from the skill core; their meaning is unchanged.

## Scope and mode

- Honor the selected item's acceptance boundary. A completed substage does not complete the parent item; record the remainder.
- Unless the owner has authorized a broader scope, work on one item at a time and do not automatically begin the next. When the owner permits a related track or a continuous range, respect that scope without silently replacing existing priorities.
- Keep work mode separate from permissions and budgets: authorization to continue is not blanket permission for production actions or external writes.
- When the owner prefers manual validation in real projects, do not require additional lengthy agent trials without agreement.

## Acceptance

- Keep recorded completion, pending user acceptance and fully accepted work distinct.
- If the owner authorizes a separate next track and it does not depend on pending acceptance, the earlier item remains pending while the authorized track proceeds.
- A proposed future pilot must not silently redefine an existing milestone's acceptance criteria.
- Closing a limited evaluation does not turn unperformed acceptance criteria into passing results.

## Checkpoints, pause and stop

- Keep concise checkpoints at handoffs, decisions, verified results, blockers and pauses, including what remains and how to resume.
- Distinguish a status request from a pause or stop. Verify uncertain in-flight actions before repeating them.
- **Session wrap-up:** Start no new tasks. Reach a safe checkpoint now; do not require the current feature to be finished. Stop active helpers as needed and reconcile in-flight work. Update all affected existing records: cards and the separate project journal if maintained; reconcile Handoff, status and summaries. Record verified results, actual status, remaining work and the condition for resuming; do not claim readiness or acceptance without evidence or create a redundant journal duplicating the card log. Synchronize only authorized project records to the agreed remote and verify they are present there; do not push source code or others' changes without authorization. If synchronization fails, distinguish local from remotely verified records. Check existing state before retrying so repeating wrap-up does not duplicate records or actions. An explicit immediate stop takes priority: stop as directed and report unsaved or unknown state.

## Budgets

- For explicitly budgeted work, check available usage at agreed checkpoints and record the baseline immediately before the first authorized run.
- For subscription work, use `roadctl limits --check <provider> --fresh --json` before starting and at meaningful checkpoints; the configurable roadctl default is a 10% reserve per window. Check the actual provider and registry overrides. At or below the configured reserve, do not start or continue restricted work unless the owner explicitly authorizes that task and provider; an unknown reading is not an allowance. The `--confirm` command only permits unknown readings, not a known reserve breach. Before the remaining budget is likely insufficient for the next stage, save a resumable handoff in the verified project card or journal; compact afterwards when appropriate.
- A shared subscription counter can include other activity; a list-price estimate is not a verified charge.
- A shared subscription counter can move between checks when several agents spend in parallel; the reserve check is a checkpoint, not an atomic guarantee — never promise exact compliance.
- If an agreed stop threshold is reached or a required reading is unavailable, stop the restricted work and obtain a decision; do not silently reset the baseline.

## Checkpoint, handoff and recovery

- **Checkpoint:** a short dated record in the project's own journal or card Handoff: what is done, what was verified and how, what remains, the next action, what is in flight, and the source of any permission being used (not a paraphrase of it). It is data for resuming, not a new permission.
- **Handoff:** the next session or agent reads the last checkpoint, then the plan and the working tree, before acting. State what it may do and what it must not.
- **Before compacting:** if long work may not fit in the session's context, write the checkpoint or handoff to the verified card or journal first, then compact only after it is written; a compaction discards in-flight context and is not a handoff.
- **Recovery after an interruption:** reconcile the last checkpoint with the real state first: running processes, the working tree and version control, and any external effect. Classify each in-flight action as done, not done or unknown. Do not repeat an unknown action that is not safely repeatable; keep it `unknown`, report it and ask. Re-check budget and permissions; a timeout or lost connection does not prove that a process stopped.
- **Pause and stop:** a pause starts no new work and reaches safe stopping points; a stop keeps progress without automatic rollback. Report in-flight or unknown outcomes honestly.
- **Permissions** bind to their real source and scope. Silence is not consent to expand scope, spending or external actions. Independent permitted work may continue while a question to the owner is open.

## Delegating

Portable protocol for handing work to another agent (any host) or a script. Not yet checked in live sessions; host commands below are examples to verify against the host's current documentation.

- **Package in the card.** On a board project, `roadctl delegate` puts the delegation into the card (who, host, criteria, who accepts) with a Delegation section: allowed changes, checks, stop conditions, budget, report format. Without `roadctl`, write the same package into the card or journal by hand. It needs the item's existing approval and does not widen it. One active delegation per card; parallel work is separate cards with dependencies.
- **Push (the delegating agent starts the worker via its host).** Examples: a Claude Code subagent (`road-worker`, installed by `roadctl agents-install --claude`), `codex exec -m <model>` for Codex, Hermes's own delegation. Give the worker the card id and its agent name. With roadctl it claims and reports through `roadctl claim` and `roadctl report` (each publishes only that card). Otherwise record the worker and the start in the project journal, and have the worker return the changed files and evidence there.
- **Pull from a roadctl board (the executor finds work).** `roadctl pull`, `roadctl tasks --for <agent>`, `roadctl claim`. The claim is committed and pushed alone; if it is lost (exit 1) or only local (offline, not yet exclusive), say so and do not assume you hold it.
- **Result is data.** A report that it succeeded is not evidence: check the actual files, tests and effects. Record acceptance or the reasons to return in the project journal. On a roadctl board use `roadctl accept` or `roadctl return`, then `roadctl save`. Accept only as the allowed acceptor; the delegating agent can withdraw with `roadctl undelegate`.
- **Isolate autonomous code work.** In a Git project use a separate worktree; without Git use the project's own isolation convention or a separate working directory. On a roadctl board pass that directory to `roadctl claim <id> --as <you> --workdir <dir>`. After an interruption compare the assigned directory with the checkpoint and verify any in-flight changes before continuing. Never overwrite or discard someone else's changes.
- **Who may do what.** A script or cron job can delegate but never accepts. The owner marks an item done unless its board explicitly enables the 0.16 reviewed-close rule; `accept=owner` and `owner_acceptance: required` always leave the decision to the owner.
- Instructions do not create atomicity, isolation or a spending ceiling; use the host's real mechanisms (permissions, sandbox, budgets) and say what is unknown.

## Shared checkouts

- Before a multi-file update in a shared checkout, check the current version-control state and dirty paths immediately before writing where version control is available, and apply narrow edits against freshly read content; another agent may have committed or changed the tree during planning.
- Stop on ambiguous overlapping edits, preserve unrelated work, then verify the scoped changes and links without committing or publishing unless authorized.
