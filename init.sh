#!/bin/sh
# Sets up relembra-studio for build, typecheck, lint, tests, formal verification, and eval.
#
#   ./init.sh           # check toolchain, install deps, build relembra + relembra-studio
#   ./init.sh --check   # check toolchain only
#   ./init.sh --verify  # check, install, build, typecheck, lint, test, test:node, gitleaks
set -u

usage() {
  echo "usage: ./init.sh [--check|--verify]" >&2
  exit 2
}

mode="setup"
case $# in
0) ;;
1)
  case "$1" in
  --check) mode="check" ;;
  --verify) mode="verify" ;;
  *) usage ;;
  esac
  ;;
*) usage ;;
esac

root=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P) || {
  echo "init.sh: cannot enter repository" >&2
  exit 1
}
cd -- "$root" || exit 1

problems=0
problem() {
  echo "init.sh: $1" >&2
  problems=$((problems + 1))
}

at_least() {
  version=${1#v}
  case "$version" in *.*) ;; *) return 1 ;; esac
  have_major=${version%%.*}
  rest=${version#*.}
  have_minor=${rest%%.*}
  want_major=${2%%.*}
  want_minor=${2#*.}
  [ -n "$have_major" ] && [ -n "$have_minor" ] || return 1
  case "$have_major$have_minor" in *[!0-9]*) return 1 ;; esac
  [ "$have_major" -gt "$want_major" ] ||
    { [ "$have_major" -eq "$want_major" ] && [ "$have_minor" -ge "$want_minor" ]; }
}

if command -v bun >/dev/null 2>&1; then
  bun_version=$(bun --version 2>/dev/null || true)
  if at_least "$bun_version" 1.4; then
    echo "bun: $bun_version (>= 1.4)"
  else
    problem "bun $bun_version is older than 1.4"
  fi
else
  problem "bun is not installed"
fi

if command -v node >/dev/null 2>&1; then
  node_version=$(node --version 2>/dev/null || true)
  if { at_least "$node_version" 24.16 && ! at_least "$node_version" 25.0; } || at_least "$node_version" 26.1; then
    echo "node: $node_version (24.16+ or 26.1+)"
  else
    problem "node $node_version must be >=24.16 <25 or >=26.1"
  fi
else
  problem "node is not installed"
fi

for tool in everystate cccc gitleaks; do
  if command -v "$tool" >/dev/null 2>&1; then
    echo "$tool: $(command -v "$tool")"
  else
    echo "$tool: optional tool not installed on PATH"
  fi
done

[ "$problems" -eq 0 ] || exit 1
[ "$mode" = "check" ] && exit 0

if [ -d "$root/../relembra" ]; then
  echo "Building local peer ../relembra..."
  (cd "$root/../relembra" && env -u NODE_OPTIONS bun install --frozen-lockfile && env -u NODE_OPTIONS bun run build) || exit 1
fi

env -u NODE_OPTIONS bun install --frozen-lockfile || exit 1
env -u NODE_OPTIONS bun run build || exit 1

if [ "$mode" = "verify" ]; then
  env -u NODE_OPTIONS bun run typecheck || exit 1
  env -u NODE_OPTIONS bun run lint || exit 1
  env -u NODE_OPTIONS bun test || exit 1
  env -u NODE_OPTIONS bun run test:node || exit 1
  if command -v everystate >/dev/null 2>&1 && [ -f "$root/scripts/check-formal.ts" ]; then
    env -u NODE_OPTIONS bun run check:formal || exit 1
  fi
  if command -v gitleaks >/dev/null 2>&1; then
    gitleaks git . || exit 1
  fi
fi

echo "init.sh: ready"
