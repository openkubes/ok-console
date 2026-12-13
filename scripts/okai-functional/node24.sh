#!/bin/sh
set -eu

node_bin=/opt/homebrew/opt/node@24/bin
if [ ! -x "$node_bin/node" ]; then
  node=$(command -v node || true)
  [ -n "$node" ] || { echo 'OKAI requires Node 24.' >&2; exit 1; }
  node_bin=$(dirname "$node")
fi
case "$("$node_bin/node" --version)" in
  v24.*) ;;
  *) echo 'OKAI requires Node 24. Install node@24 or put Node 24 on PATH.' >&2; exit 1 ;;
esac
PATH="$node_bin:$PATH"
export PATH
exec "$node_bin/node" "$@"
