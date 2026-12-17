# Owner chat for one project

Run the terminal and Telegram adapters from the same checkout on the same machine. They share the project directory, SQLite file and conversation ID. The project needs an existing roadctl board. Use Python 3, Node, an authenticated Codex CLI supporting `exec --json` and `exec resume`, and a separate BotFather bot for this adapter. The examples below use Linux or WSL.

```sh
umask 077
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/rmj-owner-chat"
mkdir -p "$state_dir"
project=/absolute/path/to/your/project
db="$state_dir/project.sqlite"
python3 examples/chat/client.py --project "$project" --db "$db" tui
```

For Telegram, give the adapter process `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_ID` through your local secret store. The owner ID is the numeric user ID. Start the bot in its private chat, then run the foreground adapter in a separate terminal:

```sh
python3 examples/chat/client.py --project "$project" --db "$db" telegram
```

If the host already handles Telegram, keep its bot there. For a missing channel,
add `--tasks` to the chosen client command to enable [Atlas employee tasks](../observe/telegram-tasks.md)
on the matching project. The terminal and Telegram use the same RMJ cards and schedules.
Each client confirms its own previews. The command runs without a model call.
For a standalone list without the chat client, use `./atlas tasks`.

Use a dedicated database for this project and bot. The SQLite file holds owner messages and replies. The terminal is for the same trusted local user as the bot process. The Telegram adapter checks both the sender and private chat, and binds the bot identity on first use. Both commands default to the conversation `owner`. Ctrl-C stops the foreground adapter.

Type naturally in either interface. For example, ask for a project status, then
ask why one of its cards is paused. The model can ask the local engine for board
records and explain them in its reply. Telegram acknowledges an incoming request with one message, edits it to show the current operation and elapsed time, then replaces it with the formatted reply. During model calls both interfaces show the agent, full model ID and the reasoning effort explicitly passed to Codex CLI. The terminal displays the current operation while waiting. Use `/start` for help or
`/status PROJECT` for a direct snapshot. Confirm proposals by typing their
displayed confirmation text.

Telegram and the terminal share the same local conversation. SQLite stores
processed turns, replies, pending confirmations, the native Codex session ID,
and Telegram delivery state. The owner can ask for workspace records by path, search text notes, list project directories, and compare the current local boards. Workspace reads are limited to the configured agent-workspace; they do not enable writes or follow symlinks. The runtime supplies the assistant role, actual host, bound project and channel.

The current project and card carry across the two adapters. The bot resumes that ID and supplies a bounded
window of recent completed turns. On the next conversational turn after 40 completed exchanges or 120,000 stored input/output characters since the last rotation, the Codex adapter asks the existing session for a bounded handoff (goal, decisions, open items and sources). Each retained decision includes its speaker, proposed status, source reference and an exact excerpt. Before a switch the engine checks the excerpt against the indicated speaker in a completed turn of the same conversation. Older summaries remain readable but unverified. The new session receives the validated handoff and a recent tail. The previous native ID remains recorded until the new turn succeeds. Failed summary validation leaves the conversation on the existing session. These thresholds are application heuristics; the original turns remain available in SQLite and by source reference.

A channel adapter exports `run(engine, conversation)` and registers that function in
`client.ADAPTERS`. It authenticates its sender and maps input and delivery to its
transport. Pass each turn to `channels.dispatch` with a channel name, stable message
ID and source. Assignment changes and confirmation stay in the shared engine.

Ask questions and describe tasks in ordinary text. Use `/source REF` to open an
original owner turn in this conversation. To inspect an interrupted Telegram
reply, run `python3 examples/chat/client.py --project "$project" --db "$db" status`.
A send with an unknown outcome is recorded for reconciliation. Replaying a
processed incoming update does not repeat the turn.

## Personal agent on the owner's computer

Pass `--personal` to **both** adapters and give them a dedicated SQLite file. The
agent runs in the service user's home directory with their Codex configuration,
skills, MCP servers, shell permissions and delegation rules. The project still
selects the board for built-in commands. Free text goes directly to Codex.
For example:

```sh
python3 examples/chat/client.py --personal --project "$project" --db "$state_dir/personal.sqlite" tui
```

Use the same arguments with `telegram` on the owner-only bot. Stop the previous
poller before switching. Access to the owner's private Telegram conversation can
now trigger actions as the service user. The host profile controls permissions.
The adapter passes plain-text replies back to the owner and supports follow-up
questions. Native interactive CLI permission dialogs are not relayed to the chat.

### Command menu

At startup the bot registers slash commands for the owner's private Telegram
chat. Type `/` to open the menu. The terminal shares the conversation commands. Telegram also has /notifications. In an interactive terminal type a question
at the `>` prompt and press Enter. Use Ctrl+D on an empty line to finish input.
Send an independent follow-up as an ordinary message; incoming requests are
processed in order. `/help` lists them, `/who` shows the configured agent and board, and `/usage`
reads the last recorded parent-model token counts for this conversation.
Cached input is included in total input. These lookups run locally without a
model call. Use `/status PROJECT` for the board and `/activity` for work in progress.
Use `/stop` to interrupt the current local Codex process group, or
`/steer TEXT` to interrupt it and pass a clarification to a continuation.
Actions performed before interruption may already have taken effect.
After a service interruption, `/activity` shows the last observed stage and
any saved clarification whose delivery is uncertain.

### Interactive terminal and Telegram preferences

With `--personal` and an interactive terminal supporting Python curses, F1 opens help,
F2 shows the agent, F3 shows progress, F4 shows token usage and F5 opens routines.
The terminal distinguishes speakers, prompts and status by color and text.
Set `NO_COLOR=1` for monochrome. Page Up and Page Down
scroll the last 100 turns. Ctrl+C requests an interruption. While the agent works,
the next draft stays in the input field until submitted. A pipe or a Python build
without curses uses line mode. The draft is local to this process.

Telegram's `/notifications` buttons select silent final replies, regular progress
or detailed progress. Reply to an earlier message to include a short excerpt.
Personal mode accepts photos, documents and voice up to 10 MiB per file. The adapter
retains downloads in `telegram-media` beside the chat database. Keep that directory
private. Voice requires ffmpeg, the local OpenAI Whisper CLI on PATH and a previously
downloaded multilingual `~/.cache/whisper/base.pt`. The transcript becomes part of
the model input. Treat files as untrusted data and check transcriptions before
sensitive decisions.

### Scheduled checks

Open `/routines` in either channel. Use the Telegram buttons or F5, ↑/↓ and Enter
with an empty draft in the terminal. Esc hides the menu. Both adapters use the
same board bound at startup. Browsing and editing call roadctl directly. Only
personal mode allows changes. Start with a single instruction, for example
`/routines add 2h Check the latest local build log for errors`. Set
`RMJ_ROUTINE_PROFILE` to three space-separated values (agent, model, environment)
in both processes for this shortcut. To choose them explicitly, use
`/routines new 2h AGENT MODEL ENV Check the latest build log`.

Each change needs the confirmation button or `/routines confirm CODE` within five
minutes. A new preview replaces the previous one in that conversation. On
boards configured with `autosync`, confirmation also runs `roadctl save` for
the board. On other Git boards save changes before scheduling a run.

* Open `/routines show ID` to see the action, status and controls.
* Edit with `/routines steps ID TEXT`, `/routines every ID 2h` or
  `/routines hours ID mon-fri 09:00-18:00 tz=Europe/Moscow`.
  New and changed checks are off until approved with `/routines on ID`.
* `/routines start` enables the board schedule. A check with no prior run can
  start on the next wake. `/routines pause` stops future starts across the board.
  `/routines off ID` disables a single check.
* Review recent results with `/routines history ID`.

The [user timer](../scheduler/rmj-routines.timer) and
[service](../scheduler/rmj-routines.service) check one board each minute on
Linux or WSL. Adjust the project path and environment name for your machine.
Install both files in `~/.config/systemd/user`, run `systemctl --user daemon-reload`
and `systemctl --user enable --now rmj-routines.timer`. Check the result with
`systemctl --user status rmj-routines.service`. The timer requires the current
roadctl helper. It uses its own launch templates in
`~/.config/road-map-journal/schedule/road-map-journal/conductor.json`
outside Git (mode 0600). For example, adapt the agent and absolute path below
to use the [read-only Codex worker](../scheduler/codex-routine.py).

```json
{"templates":{"codex@home-wsl":{"argv":["/usr/bin/python3","/absolute/path/to/examples/scheduler/codex-routine.py","{model}"]}}}
```

This worker lets Codex inspect local files. The runner records a short result
through `roadctl routine done`. Requests that need more access are escalated.
The timer never searches the card queue or creates new work.

### Persistent operation on one computer or VPS

Run only one poller per bot. Keep the database and credentials on that host.
The service account needs Python, Node and the authenticated Codex executable on PATH.
Use a private state directory and a permanent credential directory containing two
single-line files named `token` and `owner`. Restrict access to the service account
(0700 directory and 0600 files on Unix, a user-only ACL on Windows). These files
are plaintext. Never point a persistent service at temporary session files.
The adapter accepts `CREDENTIALS_DIRECTORY` or the two Telegram environment
variables above. The credential directory takes precedence.

On Linux or WSL with systemd, review [the user unit](rmj-personal-chat.service)
and [health probe](rmj-chat-health.service). Adjust paths to match your checkout,
including PATH for Node and optional Whisper. The templates assume the credential
directory `~/.config/road-map-journal/telegram` and personal database under
`~/.local/state/road-map-journal/personal/`. Create the private directories and
provision the files before starting the units. From this example directory run

```sh
mkdir -p ~/.config/systemd/user
cp rmj-personal-chat.service rmj-chat-health.service rmj-chat-health.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now rmj-personal-chat.service rmj-chat-health.timer
```

On Windows use Task Scheduler at sign-in, or on macOS a launch agent, with the same
personal Python command, a persistent credential directory and an absolute database
path. Set the scheduler to restart failed processes with a delay. Use a second
scheduled command `python health_check.py PATH_TO_DB` every two minutes. It exits
nonzero on an unreadable heartbeat, a failed connection or a poll older than 150 s.
The Linux timer reports failures in the user service journal.
For WSL, [watch-wsl.ps1](watch-wsl.ps1) optionally checks the running distribution
from an interactive Windows scheduled task every two minutes. Put it and
[watch-wsl.vbs](watch-wsl.vbs) in the same private directory, for example
`%LOCALAPPDATA%\Road-map Journal`. Use `%SystemRoot%\System32\wscript.exe` with
`//B //NoLogo "C:\absolute path\watch-wsl.vbs"` so Windows hides the console
before PowerShell starts. The launcher forwards the check's exit code. Set the
distribution name in the PowerShell script if it differs from Ubuntu-22.04. It checks the default paths, leaves a stopped distribution alone,
and asks Windows to show a desktop warning on the second consecutive failure.
Use `-CheckOnly` to test without notifications. Exit 0 means the poll is fresh. The probe runs
locally, so it cannot report while the whole computer or WSL distribution is off.
The default personal database also feeds `roadctl doctor`. A successful poll
establishes Telegram connectivity only. Check Codex authentication separately.

After restoring credentials, restart the service. Network errors back off from
2 to 60 seconds. A missing progress acknowledgement does not block the saved
request. The engine checks its recorded turn before executing again. An uncertain
final send stays recorded for reconciliation, without an automatic duplicate.
Existing approval, claim and capacity checks still apply to background work.

## DSH worker

Use a DSH worker entry from the machine registry and an existing approved card with an open delegation to that executor. Choose its real headless model in the local conductor profile. Configure that executor's launch template in the machine's private conductor configuration. Its argument vector is:

```json
["python3", "/absolute/checkout/examples/chat/worker.py", "--db", "/absolute/state/project.sqlite", "--project", "/absolute/project"]
```

The executor acknowledges the assignment with `roadctl assignment accept ASSIGNMENT_ID --as EXECUTOR`. From the project directory, `roadctl supervise --card CARD_ID --auto-profile PROFILE` applies the existing card admission rules. Use the CLI from this checkout if the installed version predates assignments. The worker locates the assignment through the supervisor run ID. A local receipt records the exact instruction source, worker result and basis. Open the same assignment in the terminal to read it. An instruction saved during a run can be newer than the last receipt. Keep the two sources visible until the executor has received that instruction.

The machine-local worker receipt can exist before a card report. For a supervised task to finish successfully, the worker workflow must record its checked evidence and issue the ordinary `roadctl report` as the claimant. Configure a headless DSH profile with the tools needed for the assigned task and the model recorded in the conductor profile.
