# Worker recommendations

Run `./atlas recommend REGISTRY.json NEED.json OBSERVATIONS.json` from the checkout.
Exit code 0 indicates a candidate, 1 means none are eligible and 2 means invalid input.

The request uses the RMJ role and tool requirements. Adding `agent` restricts the choice to
that worker within the owner's preference list. If the selected worker is unavailable,
the command returns no candidate. Omit `agent` to consider the list in owner order.

```json
{"role":"worker","agent":"agent@machine","env":null,"needs":["git","data:project"],"maxCost":0.5}
```

Supply observations by registry agent ID.

```json
{"agent@machine":{"available":true,"limit":"allowed","cost":"subscription"}}
```

The RMJ selector checks confirmed fit, tools, data and environment access.
A worker needs explicit availability and an allowed limit. A limit of `reserve`
or unknown cost excludes the worker. Use `subscription` for subscription costs.
Paid API providers need an agreed registry budget and a nonnegative estimate.
An optional `maxCost` caps that estimate in the same units. It is the operator's
responsibility to check freshness, currency, actual spend and permissions at launch.
This command never launches a worker or probes a provider.
