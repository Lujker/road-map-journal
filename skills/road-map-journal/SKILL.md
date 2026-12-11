---
name: road-map-journal
description: "Use when working with a project's roadmap, development plan, queue, work journal or item status: asking what is next, continuing or resuming planned work, recording a decision, updating an item, reconciling status with evidence, or wrapping up a project session. Follows the project's own conventions. Triggers include «дорожная карта», «что дальше по плану?», «продолжай разработку по плану», «запиши решение», «обнови статус пункта», «давай составим список агентов и исполнителей», «отдай F8 в автономную работу», «оставь это мне», «заведи регулярную задачу», «завершаемся», «останавливаемся»."
license: MIT
metadata:
  version: "0.4.4"
---

# Roadmap and work journal

Maintain a useful current plan and a traceable record of decisions without imposing a new layout. Follow the user's instructions and the project's conventions. Preserve existing names, identifiers, language, links, uncommitted changes, and unrelated content. For a new plan, use the language the user specifies or reasonably indicates; ask if it is unclear. Do not impose a language.

## When to use

Use for requests about a roadmap, development plan, queue, work journal, item status, or continuing planned work. Examples include “what is next on the roadmap?”, “continue the agreed item”, «дорожная карта», «план разработки», «дневник разработки», «что дальше по плану?» and «продолжай разработку по плану». Determine the requested scope from context; a status question is read-only.

For a request to wrap up the current session, including «завершаемся», «останавливаемся» and obvious typos in context, follow [Long-running work](references/long-running.md#checkpoints-pause-and-stop). A quotation or a request to stop one action alone is not a session wrap-up.

## Discover first

Identify the project root and read its instructions. Locate existing roadmaps, queues, item notes, and handoff documents; names and locations vary. Read the relevant item, its acceptance criteria, current queue and linked notes. Check the relevant implementation, version-control state if available, and evidence when the request needs a current-state assessment. Do not assume Git, a specific directory layout, or a particular status vocabulary. When roadctl is available, use `roadctl where` to find a board, including one outside the project. If the project has a board, read [Board projects](references/board.md) before editing. For multiple repositories, follow existing links; ask for an inaccessible authoritative location rather than inventing a replacement.

On a compatible board, use `roadctl project snapshot --consumer session --view skill --json` for a status or continue request. It is the canonical read-only model: keep its cursor for this consumer, but never confuse viewing or delivery with resolving an item. Translate a request to change course, plan or an owner-gated item into `roadctl project propose FILE --json`; free text itself performs no write, and the resulting preview names the separate existing gate.

For a saved local project review, use `roadctl project review show --json`; `run` makes a new mechanical review. Use `--deep` for dependency analysis and `--compare PROJECT[,PROJECT...]` only when comparison is requested. A continuity observation can be recorded in a card or routine Log as `continuity {"owner_restatements":1,"repeated_steps":0,"resumed_at":"2026-12-11T09:00:00Z","first_action_at":"2026-12-11T09:01:30Z","note":"Owner repeated the task boundaries"}`. Record one observation per return; omit unknown fields rather than guessing, and preserve known zeroes.

Select the mode implied by the request:

- **Read-only:** Answer from the relevant documents and evidence. Distinguish recorded claims from independently checked facts; make no edits.
- **Init:** If no plan exists, discuss the owner's desired way of working and propose a suitable structure, location, scope, initial items and ordering; include tracks, agent roles and initial cards when relevant. Run it as a grilling interview (see below). Obtain informed user consent before creating files; do not invent priorities or commitments.
- **Adopt:** If planning material already exists, use it in place. When the owner requests a substantial review or improvement, run the same grilling interview, tailored to what is unresolved. Explain any proposed new file, migration, or substantial rewrite and obtain informed consent first. Do not silently create a parallel source of truth.
- **Grilling interview:** Drafting, reviewing or improving a plan, a track, or the rules for unattended work (for example a project mandate) is done as a relentless interview that surfaces hidden assumptions, risks and contradictions before work starts, in rounds of numbered questions, each with your recommendation. Prefer the `grilling` skill (the owner starts the same interview with `/grill-me`), adding `domain-modeling` when the plan must be checked against a codebase and its documents (`/grill-with-docs`). If they are not installed, recommend installing them (`npx skills@latest add mattpocock/skills -g --skill grilling --skill grill-me`, plus `--skill domain-modeling --skill grill-with-docs` for the code-aware variant) and install only with permission. If the owner declines, interview in the same spirit yourself. Record the outcome in the plan itself; files such a skill writes (glossary, context, decision records) go only where the project keeps its documents and with consent. A read-only question does not start an interview.
- **Resume:** Read the latest directive, active queue, item notes, and relevant current state. Resolve contradictory or stale instructions against current evidence and the user's latest decision; ask if a consequential conflict remains. If the item is not already selected or delegated, agree on one before implementation. A saved plan or approval to document is not authorization to start work.
- **Update:** Make the requested, scoped changes to existing records. Keep the item's status, remaining work, and affected queue entries consistent; preserve history and unrelated ordering. For a new file or substantial rewrite, explain the proposed change and obtain informed consent first. A request limited to one item does not authorize implementing or rewriting the rest of the plan.

## Record and reconcile

Use the project's established arrangement. Typically, a roadmap summarizes items and their current order; a journal holds decisions, findings, evidence and history. Link rather than duplicate long details. Keep identifiers stable. Do not silently delete decisions or cancelled work: mark them superseded or cancelled with the reason when relevant.

When a decision, pause, or order changes, update affected current summaries and next-step instructions within the authorized scope; label prior instructions as historical. A change of stage, blocker, or pause ends by reconciling status, blocker, and the next action in the handoff before saving. A paused or deferred plan must not appear to be an active instruction to continue. Do not reprioritize unrelated work merely because a note was added. If a necessary correction falls outside the authorized scope, flag it to the user rather than expanding the edit.

Unless the owner has authorized a broader scope, work on one item at a time and do not automatically begin the next. A completed substage does not complete the parent item; record the remainder. Keep work mode separate from permissions and budgets: authorization to continue is not blanket permission for production actions or external writes. Keep recorded completion, pending user acceptance and fully accepted work distinct. Keep concise checkpoints at handoffs, decisions, verified results and blockers, including what remains and how to resume; verify uncertain in-flight actions before repeating them. Before a multi-file update in a shared checkout, check the version-control state and dirty paths immediately before writing, apply narrow edits against freshly read content, preserve unrelated work, and verify the scoped changes without committing or publishing unless authorized.

When a decision is irreversible or outside the approved mandate or card, ask the owner and wait for that decision. For a reversible decision within the approved scope, follow the owner’s standing rules: where they permit it, record the recommended choice and continue, making the decision and how to reverse it visible. Ask as a confirmation, a list of points with options and room for a custom answer, or a free-text question, whichever fits. `--ask` on a run summary remains a summary field; it is not a structured question or an owner answer.

On a board using `roadctl` owner questions, set the board’s `requires` to at least 0.13.0 before using the format. Use `roadctl ask` with structured JSON, checkpoint a claimed card and record the next daily overview as the undo deadline for a reversible recommendation. The owner uses `inbox`, `answer` and `undo`; the latter two are owner-only and refused unattended. `inbox defer` hides an item without resolving it. Read the exact input and limits in `roadctl help ask` and `docs/roadctl.md`; never put secrets in the board.

For work that spans several items, agents or sessions, has a budget, or where the owner authorizes a track or continuous mode, read [Long-running work](references/long-running.md) first.

When delegation is explicitly enabled by applicable owner or project instructions, apply the per-field rules and selection guidance in [Handing work over](references/handoff.md), including for work requested in chat. Do not infer permission to delegate from this skill alone. When a card goes to another agent on a board with these roadctl commands, use `roadctl handoff`, a worktree per card (`roadctl worktree`), and the shared test lock (`roadctl lock`); follow that reference. Without them, use the portable handoff protocol in [Long-running work](references/long-running.md) and the project's own isolation and test conventions.

For an always-on assignment, use four rules.

1. Agree on the expected outcome, executor and completion condition. Clarify a choice that changes scope or authority.
2. On entering a chat, read the saved assignment and current board state before starting. Honor a manual takeover and verify the writer has stopped.
3. Let the executor choose implementation details. Keep the agreed card list fixed. Record a new task, dependency or material scope change only on an owner instruction or within a current mandate. Working hours belong to the machine.
4. Leave the result location, actual checks and first unfinished step. If progress needs an owner decision, record one precise question with the assignment.

See the [always-on handoff example](references/handoff.md#continue-an-always-on-assignment) for saving work, returning from a new chat and handing a stage back.

For taking over active background work, follow the takeover steps in [Handing work over](references/handoff.md). A request or checkpoint alone is not confirmation that writers have stopped; accept only after the recorded stop proofs and access to every result have been checked.

On a roadctl 0.16.0 board where the owner has explicitly set `"close_reviewed": true`, `accept ID --rule` may close an ordinary approved card or a card admitted by a current mandate. Close only the exact revision whose tests pass and whose final independent review, from a different known canonical model, has no blockers; every criterion still needs evidence and every dependency and approval basis must still be current. For a criterion requiring a personal owner check, record the owner’s actual result. Mark cards reserving the final decision for the owner with `owner_acceptance: required`; milestone decisions remain owner-only. A board without the opt-in keeps the review-then-owner-acceptance workflow. See [Handing work over](references/handoff.md) and `docs/roadctl.md`.

## Status and evidence

Use the project's status vocabulary. If none exists, suggest OPEN, IN PROGRESS, BLOCKED, PARTIAL, and DONE, with meanings agreed for the project. Record status according to the acceptance criteria and actual evidence, not intention or a delegate's unsupported claim. For PARTIAL, name what remains and any blocker. Keep affected status references consistent.

Record checks actually performed, their outcomes and scope, and who performed them when relevant. Evidence may be historical or from another executor; label its source and applicability, and do not imply it was rerun. If later changes invalidate a check, identify or perform the appropriate verification. Never invent commands, results, test counts, approvals, or user acceptance. Automated tests, released code, and live operation are different claims: never infer live acceptance from implementation or tests. If required acceptance has not occurred, retain PARTIAL or the project's equivalent and state the missing environment or approval.

After an authorized edit, check the affected status, queue, links, and consistency with the evidence and scope. Report changes, checks actually made, and unresolved items. Do not claim verification that was not performed.

## References

- [Setup: connect once and use every day](references/setup.md) — install the skill and roadctl, hooks, where the board is, the registry and the agent name (`ROADCTL_AS`), `roadctl doctor`, how to check a connection from the working session (loaded skill, actual CLI, board, profile, state directory, hooks configured or confirmed, a test card end to end), the daily cycle, updating. Read it to «подключить, настроить, проверить подключение, новый агент или машина».
- [Generic templates](references/templates.md) — optional starting points, adapted to the project.
- [Scenarios](references/scenarios.md) — concise examples of mode and scope choices.
- [Long-running work](references/long-running.md) — tracks, checkpoints, handoff and recovery, pause and stop, acceptance, budgets, shared checkouts.
- [Board projects](references/board.md) — working in a project whose plan is a card board.
- [Handing work over](references/handoff.md) — the standard assignment (`roadctl handoff`), a worktree per card, the shared test lock, the review rule (blockers only, two rounds), savings (caveman in work, codegraph, rtk).
- [Executors and the registry](references/executors.md) — building or reviewing the list of agents that may take delegated work, with the owner.
- [Autonomous or personal work](references/autonomy.md) — the owner's decision which cards go to unattended work; how to act on «отдай в автономную работу», «оставь это мне».
- [Recurring routines](references/routines.md) — regular mostly mechanical tasks with an executor the owner names (agent, model, environment: required); creating one, permissions, escalation, finishing a run; switching on and off only on the owner's words.
- [Multi-repository reconciliation](references/multi-repo-sync.md) — preserve work and distinguish recorded, Git and live state across checkouts.
