<p align="center"><img src="assets/banner.svg" width="100%" alt="Road-map Journal + Atlas"></p>

# Road-map Journal + Atlas

<p align="center">
  <a href="https://github.com/Lujker/road-map-journal/actions/workflows/ci.yml"><img src="https://github.com/Lujker/road-map-journal/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

<p align="center"><strong>English</strong> · <a href="README.ru.md">Русский</a> · <a href="https://lujker.github.io/road-map-journal/">Website</a> · <a href="https://github.com/Lujker/road-map-journal/blob/p6.21-atlas/examples/observe/README.md">Atlas guide</a> · <a href="https://github.com/Lujker/road-map-journal/issues">Issues</a> · <a href="https://web.tribute.tg/d/WsB">♥ Tribute</a></p>

**Ask your agent “Where did we leave off?”** Road-map Journal keeps the plan, decisions and test results with the work. The next session can pick up the task even without your previous chat.

| Component | When to use it |
| --- | --- |
| [RMJ skill](skills/road-map-journal/SKILL.md) | Have an agent read and update an existing plan in its original format. |
| [roadctl](docs/roadctl.md) | Track cards in Git, queue assignments or check scheduled routines. |
| [Atlas](https://github.com/Lujker/road-map-journal/tree/p6.21-atlas) | Choose an assistant role, connect projects and set working hours. |
| [Social MCP Hub](https://github.com/Lujker/social-mcp-hub-public) | Connect messaging accounts through a local gateway with separate access for each agent. |

> Atlas is a preview on the `p6.21-atlas` branch. You can start with the skill alone. Review worker permissions and the [roadmap](ROADMAP.md) before enabling scheduled work.

## Quick start

### Skill and optional roadctl

Install the skill from the default branch and ask your agent “What is next on the roadmap?”:

```sh
npx skills add Lujker/road-map-journal --skill road-map-journal
```

For the optional `roadctl` helper, clone the default branch and install it from the checkout:

```sh
git clone https://github.com/Lujker/road-map-journal.git
cd road-map-journal
node scripts/update-installed.mjs --roadctl --apply
export PATH="$HOME/.local/bin:$PATH"
export ROADCTL_AS='codex@my-machine'  # use your registry identity
roadctl doctor
```

Add `~/.local/bin` to your `PATH` if needed. For board location, registry, hooks, daily use and updates, follow the [setup guide](skills/road-map-journal/references/setup.md). The skill works without the helper or hooks.

### Start with one board on this branch

Run `./atlas try` to see how three example requests are classified for a quick answer, a single action or continued work. Quote a Russian request after `try` to test your own wording. This preview runs locally without executing the request or calling a model. Use `./atlas clients` to find client commands and connection options without launching the clients.

On Linux or WSL with Node 24+, run `./atlas` in the `p7.2-managed` checkout. Choose **0** for roadctl only. If you already use an agent, you can share a single project's cards without adding a role or scheduler.

1. Preview `./atlas tools`, then run `./atlas tools --apply`.
2. Run `./atlas mcp --root ~/projects/demo` with the path to your existing project. Append `--apply` to install. This step needs npm and registry access.
3. Check `./atlas doctor`. Preview `./atlas connect codex` or choose `claude`, `openclaw`, `hermes` or `dsh`. Use `--apply` to edit the default client profile. `./atlas connect mcp` prints a snippet for other clients.
4. Ask for a known card by ID in a new session. See [registration and undo](examples/observe/README.md#register-one-client).

### Inspect a website without a board

On Linux x64 or WSL with Node 24+, try `./atlas browser search "Playwright locators"`. The public query goes to Parallel. Append `wiki` or `github` for a specific source. Keep private data out.
For interactive pages, run `./atlas browser install` (about 130 MB), `./atlas browser doctor`, then `./atlas browser open https://demo.playwright.dev/todomvc/`. The [browser guide](examples/observe/README.md#browser-for-a-foreground-owner-or-an-mcp-client) covers agent setup, explicit permissions, checks and session cleanup.

To validate existing Codex settings, Atlas looks for Python 3.11+ in PATH or uses tomli with Python 3.10. Existing YAML needs PyYAML. No parser is downloaded.
`./atlas clients` lists the registrations Atlas has recorded. You can remove a new registration while keeping later ones. Preview with `--undo` first. Use `--json` for script output. [How recovery works](examples/observe/README.md#register-one-client).

For agents, use `./atlas browser install --mcp`, then `./atlas connect codex browser`. Substitute any client shown by `./atlas clients`. Review the preview before adding `--apply`. Remove the entry with `./atlas connect codex browser --undo --apply`. Use `./atlas connect mcp browser` to print a JSON snippet. This browser connection needs no board, role or scheduler.

### Try Atlas (preview branch)

On Linux or WSL with Node 24+:

```sh
git clone --branch p6.21-atlas https://github.com/Lujker/road-map-journal.git road-map-journal-atlas
cd road-map-journal-atlas
./atlas
```

The guided setup is in Russian. Use `./atlas --discover` for an agent, or `./atlas doctor` to check an installation. The [Atlas guide](https://github.com/Lujker/road-map-journal/blob/p6.21-atlas/examples/observe/README.md#first-setup) covers presets, client connections, backups and optional integrations. Preview commands before applying changes; connections and project access remain under the owner's control. The optional Hub runs on your own machine. Its default reader can read every chat on the selected account.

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
