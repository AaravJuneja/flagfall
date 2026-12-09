#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
if command -v uv >/dev/null 2>&1; then
    exec uv run --locked --project "$root" python "$root/scripts/install-stockfish.py" "$@"
fi
exec python3 "$root/scripts/install-stockfish.py" "$@"
