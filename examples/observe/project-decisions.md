# Project decisions

Use a short confirmed decision and a source reference. The CLI reads the board
configuration and the decision log in `BOARD/notes/project-decisions.json`.
It creates the notes directory on first write. Keep private conversations and
secrets out of the input. The supplied text will be stored as written.

```sh
board=/path/to/project/board
change='{"action":"add","id":"D1","decision":"Use the existing board","source":"owner meeting notes","date":"2026-12-16"}'
printf '%s' "$change" | ./atlas decisions preview "$board"
# Review the old and new values and replace BASE with the returned digest.
printf '%s' "$change" | ./atlas decisions apply "$board" BASE
./atlas decisions list "$board"
./atlas decisions history "$board" D1
```

Use the same fields for `replace`. A `revoke` request takes `action`, `id`,
`source` and `date`. History retains previous entries. Listing returns the
current decisions only. A changed request or file requires a new preview.
A revoked ID cannot be reused. Synchronize the board as usual after applying.
After a crash, check that no apply process remains before removing a stale
`project-decisions.json.lock` directory.
