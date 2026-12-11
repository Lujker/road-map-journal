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

1. Ask a free question or describe a task. Give the existing card ID, executor, expected outcome and completion condition when asked. Inspect the proposal and confirm as directed.
2. Keep the returned assignment ID. In the other interface, ask for the result for that ID. A saved assignment, an acknowledgement by the executor, a supervisor start and a worker result are separate records.
3. Restart either interface with the same arguments. To clarify one of two assignments, select it from the list, then send the new instruction with `/clarify TEXT`. Check the displayed target and confirm. Open the assignment again to see which instruction the worker actually received. Enter `/source REF` in either interface to open the original owner turn or its confirmation in this conversation.
4. To inspect an interrupted Telegram reply, run `python3 examples/chat/client.py --project "$project" --db "$db" status`. A send with an unknown outcome is recorded for reconciliation. Replaying a processed incoming update does not repeat the turn.

The board holds the assignment and instruction sources. The local database binds channels to the native Codex session and holds transport receipts. Use ordinary roadctl admission for worker starts. Access to the owner's chat does not change approvals, claims, working hours or capacity.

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
chat. Type `/` to open the menu. The terminal accepts the same commands. In an interactive terminal type a question
at the `>` prompt and press Enter. Use Ctrl+D on an empty line to finish input.
For an independent follow-up use `/queue TEXT`, or send `/queue` followed by
the request in your next message in the same channel. An assignment is a
project-board record with an executor and expected outcome; chat questions and
queued requests do not require creating an assignment.
`/help` lists them, `/who` shows the configured agent and board, and `/usage`
reads the last recorded parent-model token counts for this conversation.
Cached input is included in total input. These lookups run locally without a
model call. Use `/status PROJECT` for the board and `/activity` for work in progress.
Use `/stop` to interrupt the current local Codex process group, or
`/steer TEXT` to interrupt it and pass a clarification to a continuation.
Actions performed before interruption may already have taken effect.
After a service interruption, `/activity` shows the last observed stage and
any saved clarification whose delivery is uncertain.

## DSH worker

Use a DSH worker entry from the machine registry and an existing approved card with an open delegation to that executor. Choose its real headless model in the local conductor profile. Configure that executor's launch template in the machine's private conductor configuration. Its argument vector is:

```json
["python3", "/absolute/checkout/examples/chat/worker.py", "--db", "/absolute/state/project.sqlite", "--project", "/absolute/project"]
```

The executor acknowledges the assignment with `roadctl assignment accept ASSIGNMENT_ID --as EXECUTOR`. From the project directory, `roadctl supervise --card CARD_ID --auto-profile PROFILE` applies the existing card admission rules. Use the CLI from this checkout if the installed version predates assignments. The worker locates the assignment through the supervisor run ID. A local receipt records the exact instruction source, worker result and basis. Open the same assignment in the terminal to read it. An instruction saved during a run can be newer than the last receipt. Keep the two sources visible until the executor has received that instruction.

The machine-local worker receipt can exist before a card report. For a supervised task to finish successfully, the worker workflow must record its checked evidence and issue the ordinary `roadctl report` as the claimant. Configure a headless DSH profile with the tools needed for the assigned task and the model recorded in the conductor profile.
