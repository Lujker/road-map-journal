# Road-map Journal

**English** · [Русский](README.ru.md)

A portable [Agent Skill](https://agentskills.io/) that keeps a project's roadmap, next steps and decision history useful across AI coding sessions. It follows your project's own plan and conventions instead of replacing them.

**Install:** `npx skills add Lujker/road-map-journal --skill road-map-journal`

**Try:** ask your agent "What is next on the roadmap?" or «Что дальше по плану?»

> Early development: installation and a few short behavioral checks were done. Discovery by every agent and behavior on long-running projects are not fully verified; review changes before accepting them. See [ROADMAP.md](ROADMAP.md).

## Quick start

For Atlas on Linux or WSL with Node 24+, run `./atlas` from the checkout for a Russian walkthrough or use `./atlas --discover` for an agent. To [set up a digital employee or personal assistant for someone else](examples/observe/README.md#first-setup), share a preset with the role, initiative level and hours. The owner selects local projects and connections. No skill or hooks required.

Choose from [three role presets](examples/observe/presets/README.md). Preview [client registration](examples/observe/README.md#register-one-client) with `./atlas connect openclaw` and undo with `./atlas connect openclaw --undo`. Use the [backup guide](examples/observe/backup.md) to move behavior settings between machines.

Check the installation with `./atlas doctor`. Preview missing files with `./atlas repair`, [task access via MCP](examples/observe/README.md#follow-a-task-from-another-client) with `./atlas mcp --project NAME` or Social MCP Hub setup from a local checkout with `./atlas hub CHECKOUT`. Append `--apply` to a preview command to make changes.

```sh
git clone https://github.com/Lujker/road-map-journal && cd road-map-journal   # scripts/update-installed.mjs lives in the checkout
npx skills add Lujker/road-map-journal --skill road-map-journal   # the skill
node scripts/update-installed.mjs --roadctl --apply               # roadctl and the command ~/.local/bin/roadctl (put ~/.local/bin in PATH)
roadctl hook-install --claude --user --apply                      # also --codex, --hermes (user-level), --git (per repository)
export ROADCTL_AS='codex@my-machine'                              # example; substitute your name from the registry
roadctl doctor                                                   # one read-only check; it prints the fix for each problem
```

Everything beyond that — the registry, where the board is, the daily cycle, updating — is in [skills/road-map-journal/references/setup.md](skills/road-map-journal/references/setup.md).

## What it does

- Finds an existing roadmap and follows the project's conventions instead of replacing them.
- Keeps the current state and next actions concise; records significant decisions and evidence separately when useful.
- Resumes work using the actual project state, and distinguishes implemented, tested and accepted work.
- Supports starting, adopting, resuming and updating a plan, plus read-only status questions.
- Uses the language already used in a project, or agrees on one with the user for a new plan.

The skill is an instruction set, not a task tracker or a guarantee that an agent will follow every rule. Its operation depends on the model, host, permissions and project instructions. It adds no service, hooks, scheduled jobs or executable helpers. An optional maintenance script lives in `scripts/` outside the skill folder and is not installed with it.

## How it works

The top of the diagram is the skill alone: an agent session reads and records the plan. Everything below it is the optional board and `roadctl` helper for unattended work, which follows the cycle of an always-on agent: sleep, wake on a timer, decide without a model, do one bounded run, write the result back, report to the owner.

```mermaid
flowchart LR
  owner(["👤 Owner"])
  board[("📋 Board in git<br/>plan · cards · routines")]
  timer(["⏰ Timer"])
  tick{"roadctl tick<br/>work to do?<br/>limits OK?"}
  sleep(["💤 Sleep<br/>no tokens spent"])
  run["🤖 One bounded agent run<br/>routine · orchestrator · task"]
  digest["✉️ Short digest<br/>problems · questions · daily"]

  owner -- "plans, approves<br/>(agent session + skill)" --> board
  timer --> tick
  board -.-> tick
  tick -- no --> sleep
  tick -- yes --> run
  run -- "results, evidence" --> board
  board --> digest
  digest --> owner

  classDef person fill:#fde68a,stroke:#b45309,color:#1f2937
  classDef store fill:#bfdbfe,stroke:#1d4ed8,color:#1f2937
  classDef step fill:#ddd6fe,stroke:#6d28d9,color:#1f2937
  classDef rest fill:#e5e7eb,stroke:#6b7280,color:#1f2937
  class owner person
  class board store
  class timer,tick,run,digest step
  class sleep rest
```

The unattended-work design was compared with and refined after Anthropic's article [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) (2026-11-13); [docs/always-on-model.md](docs/always-on-model.md) maps our parts onto its five primitives and lists what we deliberately do differently.

## Usage

Ask your agent, for example:

- “Adopt the existing project plan; don't change our structure.”
- “What is next on the roadmap?”
- “Continue the agreed item, but don't start another one.”
- “Record the decision and update what remains.”
- “Reconcile this item's status with the code and available evidence.”
- «Что дальше по дорожной карте?»
- «Продолжай разработку по согласованному пункту.»

When starting a new plan, the skill discusses the desired way of working and asks about decisions it cannot infer. Drafting, reviewing or improving a plan, a track or the rules for unattended work is done as a grilling interview that surfaces risks and contradictions early: the skill uses `grilling` from [mattpocock/skills](https://github.com/mattpocock/skills) (the owner's commands `/grill-me`, or `/grill-with-docs` with `domain-modeling` when the plan must match a codebase), offers to install them if they are missing (`npx skills@latest add mattpocock/skills -g --skill grilling --skill grill-me`), and otherwise interviews in the same spirit itself. The optional skill is never installed without permission. An ordinary read-only question should not trigger an interview or create files.

Synthetic examples in English and Russian, with expected behavior, are in [examples/](examples/README.md). They are proposed checks, not run results.

## Installation

```sh
npx skills add Lujker/road-map-journal --skill road-map-journal
```

Review the source before installation and choose the intended agent and scope when prompted. A non-interactive project-scoped installation with `--agent claude-code --yes --copy` was tested in WSL. Separate user-scope discovery and explicitly invoked skill-use checks were performed on selected Claude Code and Codex installations; they do not establish automatic activation or compatibility on every host.

For a manual installation, copy the **entire** `skills/road-map-journal/` directory, including `references/`, into the skill directory documented by your agent. Installing the files alone does not establish that the agent discovers or follows them.

An optional card-board format and helper for larger projects are described in [docs/board-spec.md](docs/board-spec.md), [docs/roadctl.md](docs/roadctl.md) and [docs/pointer-templates.md](docs/pointer-templates.md); they are not needed to use the skill.

**Updating** is a manual, per-host action; reinstalling can overwrite local edits. See [docs/updating.md](docs/updating.md), including an optional update script.

## Layout

```text
skills/road-map-journal/
├── SKILL.md
└── references/
    ├── autonomy.md
    ├── board.md
    ├── executors.md
    ├── handoff.md
    ├── long-running.md
    ├── multi-repo-sync.md
    ├── routines.md
    ├── scenarios.md
    ├── setup.md
    └── templates.md
```

The source skill is model-neutral. A particular agent may have different discovery rules or tooling. Project and user instructions take precedence over the skill's defaults.

## Development and limitations

See [ROADMAP.md](ROADMAP.md) for the plan, [CHANGELOG.md](CHANGELOG.md) for releases and [evaluation scenarios](evals/scenarios.md) for proposed behavioral checks. Those scenarios are not results. No superiority over alternatives or cross-agent compatibility is claimed without comparable tests.

See [PROVENANCE.md](PROVENANCE.md) for the origin of the repository's material. Issues and contributions are welcome. Do not include private project plans, tokens, customer information or session transcripts in reports. The public draft is available under the [MIT License](LICENSE). Do not copy substantial third-party material without compatible permissions and attribution.
