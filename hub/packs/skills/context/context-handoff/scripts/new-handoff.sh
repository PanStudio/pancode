#!/usr/bin/env bash
# Print the target path for a handoff document: <repo-root>/.pancode/handoffs/handoff-<date>[-<slug>].md.
# Writes nothing. PanCode seeds task memory only from that directory, so the path is fixed.
#
#   new-handoff.sh [slug]
set -euo pipefail

slug="${1:-}"
date_str="$(date +%F)"

# Prefer the git repo root; fall back to the current directory.
if root="$(git rev-parse --show-toplevel 2>/dev/null)"; then :; else root="$PWD"; fi
dir="$root/.pancode/handoffs"

if [ -n "$slug" ]; then
	# Normalize the slug: lowercase, non-alphanumerics to hyphens, trim.
	slug="$(printf '%s' "$slug" | tr '[:upper:]' '[:lower:]' | tr -cs 'a-z0-9' '-' | sed 's/^-//;s/-$//')"
	printf '%s/handoff-%s-%s.md\n' "$dir" "$date_str" "$slug"
else
	printf '%s/handoff-%s.md\n' "$dir" "$date_str"
fi
