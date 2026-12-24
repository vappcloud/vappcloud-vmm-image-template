#!/bin/sh
# Keeps the vApp MCP and the vApp skills of this VM up to date, for the user who runs it.
# The source is the public repository vappcloud/ai-agent-toolkit. The image holds a git copy:
# 1. First start: install the plugin for Claude Code and Codex from the copy. No network needed.
# 2. Every start: move the copy to the newest master, then update the two installed plugins.
# Without GitHub the copy stays as it is. A plugin that the person disabled or removed stays so.
#
# With --from-copy it only installs and updates the two plugins and leaves the copy alone: for the
# other accounts of a shared VM, which can read the copy but not change it. No network needed.
set -eu
LC_ALL=C
export LC_ALL

market=${AI_MARKETPLACE_DIR:-/opt/vapp/ai-marketplace}
fetch_seconds=${AI_TOOLKIT_FETCH_SECONDS:-120}
copy=$market/ai-agent-toolkit
plugin=ai-agent-toolkit@vappcloud
state=$HOME/.local/state/ai-toolkit
failed=0
fresh=

say() { echo "ai-toolkit-refresh: $*" >&2; }
have() { command -v "$1" >/dev/null 2>&1; }
installed() { [ -e "$state/$1.installed" ]; }
# Installed before this run, or the copy moved after the install.
outdated() { have "$1" && installed "$1" && case $fresh in *" $1 "*) return 1 ;; esac; }

# plugins: 1 = update them now, 0 = only after the copy moved.
case ${1:-} in
  '') plugins=0 ;;
  --from-copy) plugins=1 ;;
  *)
    say "unknown option"
    exit 2
    ;;
esac

if [ ! -d "$copy/.git" ]; then
  say "there is no copy in $copy"
  exit 1
fi

# install <agent> <catalog> <verb>: once per agent, so later starts do not undo what the person
# changed. The catalog may be there already, so only the plugin install decides.
install() {
  have "$1" && ! installed "$1" || return 0
  "$1" plugin marketplace add "$2" </dev/null >/dev/null 2>&1 || true
  if "$1" plugin "$3" "$plugin" </dev/null >/dev/null; then
    mkdir -p "$state"
    : > "$state/$1.installed"
    fresh="$fresh $1 "
  else
    say "$1 did not accept the plugin, the next start tries again"
    failed=1
  fi
}

fetch() {
  [ "$fetch_seconds" -gt 0 ] || return 1
  # Only this service writes the copy, so a lock file is left from a VM that stopped too early.
  find "$copy/.git" -type f -name '*.lock' -exec rm -f {} +
  last_try=$(($(date +%s) + fetch_seconds - 5))
  until reason=$(GIT_TERMINAL_PROMPT=0 git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 \
    -C "$copy" fetch --quiet --depth 1 origin master </dev/null 2>&1); do
    if [ "$(date +%s)" -gt "$last_try" ]; then
      say "GitHub is not reachable, keeping the copy ($(printf '%s\n' "$reason" | head -n 1))"
      return 1
    fi
    sleep 5
  done
  git -C "$copy" reset --quiet --hard FETCH_HEAD || {
    say "the copy could not be updated"
    return 1
  }
}

# Codex has no update command, and "plugin add" also turns a disabled plugin on again.
codex_enabled() {
  codex plugin list --json </dev/null 2>/dev/null | node -e '
    const { installed = [] } = JSON.parse(require("fs").readFileSync(0, "utf8"));
    process.exit(installed.some(p => p.pluginId === process.argv[1] && p.enabled === true) ? 0 : 1);
  ' "$plugin" 2>/dev/null
}

install claude "$copy" install
install codex "$market" add

if [ "$plugins" = 0 ] && fetch; then
  say "the copy is at $(git -C "$copy" rev-parse HEAD)"
  fresh=
  plugins=1
fi

if [ "$plugins" = 1 ]; then
  if outdated claude; then
    claude plugin marketplace update vappcloud </dev/null >/dev/null || say "Claude Code kept its old catalog"
    claude plugin update "$plugin" </dev/null >/dev/null || say "Claude Code did not update the plugin"
  fi
  if outdated codex; then
    if codex_enabled; then
      codex plugin add "$plugin" </dev/null >/dev/null || say "Codex did not update the plugin"
    else
      say "the Codex plugin is off or removed, leaving it so"
    fi
  fi
fi

exit "$failed"
