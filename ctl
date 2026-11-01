#!/bin/sh
# The agent API command line (scripts/friendu-ctl.ts) without pnpm around it: clean output, and
# its exit code (0 ok, 1 error, 2 wait timed out) passes straight through.
exec "$(dirname "$0")/node_modules/.bin/tsx" "$(dirname "$0")/scripts/friendu-ctl.ts" "$@"
