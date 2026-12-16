# Project decisions

A small local CLI for explicitly curated, confirmed decisions. It reads only
`BOARD/notes/project-decisions.json`, never cards, logs or conversations. Create
`notes/` in an existing board first. Supply a short decision and source reference,
not a transcript or private correspondence. The CLI cannot detect private text
entered deliberately. Files are local; use the project's normal board sync process.

```sh
cli=examples/observe/project-decisions.mjs
board=/path/to/project/board
printf '%s' '{"action":"add","id":"D1","decision":"Use the existing board","source":"owner meeting notes","date":"2026-12-16"}' | node "$cli" preview "$board"
# Inspect change and previous, then use the returned base and the same JSON:
printf '%s' '{"action":"add","id":"D1","decision":"Use the existing board","source":"owner meeting notes","date":"2026-12-16"}' | node "$cli" apply "$board" BASE
node "$cli" list "$board"
node "$cli" history "$board" D1
```

`replace` takes the same fields as `add`. `revoke` takes `action`, `id`,
`source` and `date`. History retains previous entries; listing returns only the
latest non-revoked decisions. A changed file invalidates its preview; preview
again before applying. Applies serialize through a lock directory beside the
file; if a process crashes, remove that directory only after checking no apply
is running. A revoked ID cannot be reused. Dates are supplied by the operator.
