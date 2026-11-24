#!/bin/sh
# Fails if any tracked file carries upstream's commercial-licence marker.
# The marker is built from two parts so this script does not match itself.
# LICENSE is exempt: it quotes the marker to define it.
set -eu

marker="$(printf '%s %s' '@license' 'Enterprise')"

matches="$(git ls-files -z | xargs -0 grep -lF -- "$marker" 2>/dev/null | grep -vx 'LICENSE' || true)"

if [ -n "$matches" ]; then
  echo "Files under upstream's commercial licence must not be in this repository:" >&2
  echo "$matches" >&2
  exit 1
fi

echo "No commercial-licence marker found in $(git ls-files | wc -l) tracked files."
