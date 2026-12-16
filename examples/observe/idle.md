# Idle and recovery fixture

Run under the shared lock:

```
roadctl lock --project road-map-journal -- node --test examples/observe/idle.test.mjs examples/observe/events.test.mjs
roadctl lock --project road-map-journal -- node --test --test-name-pattern='missed intervals offer one run' scripts/roadctl/run-ledger.test.mjs
```

With one synthetic project, work details and journal enabled, the JSON-serialized MCP tool arrays are 870 UTF-8 bytes for the two `--tasks-only` tools and 2812 bytes for the full seven-tool catalog. This compares catalog payloads, not tokens, total model context, or dynamic loading by a host. The test runs the actual catalog builder with a stub MCP transport; the exact byte count depends on configuration and may change with schemas.

Five idle wake turns route zero simulated model calls; one pending decision after recovery routes one, and a repeated turn routes zero after the fixture marks it handled. This uses Atlas `wake` and RMJ `routeSnapshot` with an in-memory stand-in for the decision source and model; it does not establish that arbitrary model actions are idempotent. The separate real RMJ ledger fixture checks that missed routine intervals offer one run and that completion prevents catch-up repeats. The events tests cover consent, batching, failed delivery, restart and concurrent ticks. A failed ambiguous delivery is not retried, so it remains available in the inbox but may not have reached the recipient.

No live profile, scheduler, network, delivery or model is used. Existing RMJ scheduling and event claims already coalesce or suppress repeats; no wake optimization was added without a measured safe improvement.
