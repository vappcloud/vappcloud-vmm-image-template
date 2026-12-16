#!/bin/sh
# Registers the vApp MCP server for the AI tools of this image, for the user who runs it.
# It writes only that user's own tool settings: no sign-in and no token. The user signs in
# later, inside the tool. It does its work once: a marker stops later boots from undoing
# what the user changed on purpose. Delete the marker to run it again.
set -eu
umask 077
LC_ALL=C
export LC_ALL

name=vapp
url=${VAPP_MCP_URL:-}
# The address is written into a TOML string, so only plain address characters are let through.
# The MCP server itself refuses a query or a fragment.
case "$url" in
  *[!A-Za-z0-9._~:/-]*) valid=no ;;
  https://?*|http://?*) valid=yes ;;
  *) valid=no ;;
esac
if [ "$valid" != yes ]; then
  echo "ai-workstation-mcp-setup: VAPP_MCP_URL must be a plain http(s) address without a query" >&2
  exit 2
fi

state_dir=${XDG_STATE_HOME:-"$HOME/.local/state"}/ai-workstation
marker=$state_dir/mcp-setup.done
[ ! -e "$marker" ] || exit 0

failed=0

# Claude Code: its own CLI merges the entry into the user's settings without a network call.
# A refusal is fine when the server is there already; that check also passes offline.
if command -v claude >/dev/null 2>&1; then
  if ! claude mcp add --transport http --scope user "$name" "$url" >/dev/null 2>&1 &&
     ! claude mcp get "$name" >/dev/null 2>&1; then
    echo "ai-workstation-mcp-setup: Claude Code did not accept the server" >&2
    failed=1
  fi
fi

# Codex: its own add command contacts the server to look for a sign-in, which a boot-time
# step must not depend on. The two lines below are exactly what that command writes.
if command -v codex >/dev/null 2>&1; then
  codex_home=${CODEX_HOME:-"$HOME/.codex"}
  config=$codex_home/config.toml
  if ! grep -q "^[[:space:]]*\[mcp_servers\.$name\]" "$config" 2>/dev/null; then
    mkdir -p "$codex_home"
    {
      if [ -s "$config" ]; then
        # Start on a fresh line, one blank line after the user's own settings.
        [ -z "$(tail -c 1 "$config")" ] || echo
        echo
      fi
      printf '[mcp_servers.%s]\nurl = "%s"\n' "$name" "$url"
    } >> "$config" || failed=1
  fi
fi

[ "$failed" -eq 0 ] || exit 1
mkdir -p "$state_dir"
: > "$marker"
