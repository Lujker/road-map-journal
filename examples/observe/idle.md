# Idle and recovery checks

Run the following checks from the RMJ checkout under the shared lock.

```sh
roadctl lock --project road-map-journal -- node --test examples/observe/idle.test.mjs examples/observe/events.test.mjs
roadctl lock --project road-map-journal -- node --test --test-name-pattern='missed intervals offer one run' scripts/roadctl/run-ledger.test.mjs
```

With a single synthetic project, work details and journaling enabled, the
seven-tool MCP catalog took 2,812 bytes of UTF-8 JSON. The two task tools took
870 bytes. This measures the actual catalog builder with a stub transport.
The figures depend on project names and schemas. They exclude other model
context and say nothing about token billing.

Atlas `wake` and RMJ `routeSnapshot` made zero calls to a simulated model on
five idle checks. One pending decision led to one call after recovery and
none after the fixture marked it handled. The RMJ ledger test separately
checks that missed intervals lead to a single run.

When there are no pending notices, Atlas skips the permission lookup and
database write. For pending events, it rechecks consent and claims the
batch before delivery. Ambiguous delivery stays visible in the inbox and
is never retried automatically. Tests cover restart and concurrent checks.
