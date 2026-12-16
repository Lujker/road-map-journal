# One assignment across clients

This example uses the same RMJ assignment ID when a conversation or client changes. Run the isolated integration proof from the repository root.

```sh
roadctl lock --project road-map-journal -- node --test examples/observe/handover.test.mjs
```

The test uses two clones of a local bare Git repository, separate machine state directories, and a shared working directory. It starts no writer or model. It checks the goal, tracked edit, recorded check, latest clarification, takeover refusal and continuation after the owner cancels the request. It also checks that the supervisor rejects a second start with no run ID during takeover. A physical transfer and process termination still require separate testing.

## Procedure

Use compatible roadctl versions on all clients. Share and synchronize the board, including its assignment, and make the actual worktree and its changes accessible to the receiver by an agreed transfer or shared filesystem. `assignment resume` reads the claim's workdir on the current machine. A missing path is a reason to reconcile, not to recreate the work. The diff excludes untracked contents. Preserve those separately. Board reports are claims, so rerun the relevant checks against the transferred revision and changes.

1. On the first client, save and accept the assignment with `roadctl assignment save FILE --by OWNER` and `roadctl assignment accept ID --as AGENT`. Record the work and checks on the card. Before leaving, preserve tracked and untracked changes and identify any in-flight operations.
2. If the owner needs clarification, `roadctl pause --reason 'waiting for clarification'` stops new ticks **on that machine**. It does not stop an existing writer. To stop supervised runs there, the owner can use `roadctl pause --now`. The owner records the clarification on the same assignment with `roadctl assignment instruct ID --by OWNER --source REF --note TEXT`. Synchronize the board using the project's agreed mechanism.
3. For an actual transfer of control, update all clients and set the board's `requires` to at least `0.20.0` with its other required course and mandate gates configured. Request the project gate with `roadctl takeover request --to RECEIVER --by OWNER`. A published request blocks new development starts. An offline, local-only request does not. Inspect `roadctl takeover show` and its sync status. The request itself does not prove that the old writer stopped.
4. The old supervised writer checkpoints with `roadctl takeover checkpoint --card CARD --as AGENT --hash HASH --file FILE --did TEXT --not-checked TEXT --note TEXT`. After it and its process group end successfully, its supervisor publishes a stop proof. If offline, reconcile the local proof on that same machine and state directory with `roadctl takeover reconcile --as AGENT --hash HASH`. Transfer the exact result file separately. Takeover does not transfer it. See `docs/roadctl.md` under Project takeover for multiple writers and recovery.
5. On the receiving client, refresh the shared board, inspect `roadctl takeover show`, and run `roadctl takeover accept --as RECEIVER --hash HASH` with the latest hash. If the writer's state or proof is unknown, acceptance refuses. Do not launch another writer or cancel the gate on the assumption that it stopped. Resolve the old process and its effects first. Acceptance requires every claimed writer's proof and access to each matching result file.
6. Inspect `roadctl assignment resume ID` for the same goal, current owner instruction, claim, worktree diff, reports, checks and next criterion. Reconcile differences and rerun checks before continuing. Follow `roadctl takeover return --card CARD` / `--stage` with the latest hash as documented when returning control. Clear any separate local pause on the affected machine with owner-authorized `roadctl resume`.

The test cancels the request only because its fixture never starts a writer. This is not evidence that cancellation is safe in a real uncertain run. Assignment state and local pause are not cross-machine process locks. A published takeover gate and a verified stop are separate requirements.
