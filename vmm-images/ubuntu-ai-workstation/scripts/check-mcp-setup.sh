#!/bin/sh
# Build-time proof that the first-boot MCP setup works with the tool versions of this image.
# It runs the real setup against a throwaway HOME; nothing of that HOME stays in the image.
set -eu
umask 022
export PATH=/usr/local/bin:/usr/bin:/bin
test -x /usr/local/bin/ai-workstation-mcp-setup
test -s /etc/systemd/system/ai-workstation-mcp-setup.service
. /etc/vapp/ai-workstation-mcp.env
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT HUP INT TERM
home=$work_dir/user
mkdir "$home"
run_setup() {
  env -i PATH="$PATH" HOME="$home" VAPP_MCP_URL="$VAPP_MCP_URL" /usr/local/bin/ai-workstation-mcp-setup
}
run_setup
# Claude Code keeps user-wide servers in its settings file; Codex must read its entry back.
grep -F -q "\"$VAPP_MCP_URL\"" "$home/.claude.json"
env -i PATH="$PATH" HOME="$home" codex mcp get vapp | grep -F -q "url: $VAPP_MCP_URL"
# A second run must leave both files as they are.
before=$(cat "$home/.claude.json" "$home/.codex/config.toml" | sha256sum)
run_setup
after=$(cat "$home/.claude.json" "$home/.codex/config.toml" | sha256sum)
test "$before" = "$after"
