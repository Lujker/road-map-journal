#!/bin/sh
# Use a local Hub checkout as the optional first argument and set HUB_PYTHON for its venv.
set -eu
cd "$(dirname "$0")/../.."
node --test scripts/setup-atlas.test.mjs scripts/atlas-*.test.mjs \
  examples/observe/idle.test.mjs examples/observe/events.test.mjs \
  examples/observe/worker-choice.test.mjs examples/observe/project-decisions.test.mjs \
  examples/observe/handover.test.mjs examples/observe/work-details.test.mjs \
  examples/observe/hub-reply.test.mjs examples/observe/observe.test.mjs examples/observe/profile.test.mjs
node --test --test-name-pattern='missed intervals offer one run' scripts/roadctl/run-ledger.test.mjs
python3 -B scripts/testkit/atlas-connect-test.py
if [ "$#" -eq 0 ]; then
  echo 'Hub checks skipped. Supply a local checkout to exercise the test gateway.'
  exit 0
fi
for check in hub reply workflows; do
  "${HUB_PYTHON:-$1/.venv/bin/python}" -B "scripts/testkit/atlas-$check-smoke.py" "$1"
done
"${HUB_PYTHON:-$1/.venv/bin/python}" -B scripts/testkit/atlas-hub-smoke.py "$1" --scoped
"${HUB_PYTHON:-$1/.venv/bin/python}" -B scripts/testkit/atlas-extension-smoke.py
