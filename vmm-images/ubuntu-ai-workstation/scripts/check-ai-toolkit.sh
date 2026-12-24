#!/bin/sh
# Build-time proof that both agents of this image accept the toolkit. It runs the real refresh
# without a fetch against a throwaway HOME; nothing of that HOME stays in the image. Nothing here
# needs the MCP server to answer.
set -eu
umask 022
export PATH=/usr/local/bin:/usr/bin:/bin
copy=/opt/vapp/ai-marketplace/ai-agent-toolkit
test -x /usr/local/bin/ai-toolkit-refresh
test -s /etc/systemd/system/ai-toolkit-refresh.service
# The guest bridge gives a run its address and its token through these two variables. A toolkit that
# does not read them would silently use the default address.
grep -F -q '${VAPPCLOUD_MCP_URL:-' "$copy/.mcp.json"
grep -F -q 'VAPPCLOUD_MCP_HEADERS_FILE' "$copy/scripts/mcp-headers.mjs"
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT HUP INT TERM
home=$work_dir/user
mkdir "$home"
as_new_user() { env -i PATH="$PATH" HOME="$home" "$@"; }

as_new_user AI_TOOLKIT_FETCH_SECONDS=0 /usr/local/bin/ai-toolkit-refresh
# The second run updates both plugins, as for a person of a shared VM.
as_new_user /usr/local/bin/ai-toolkit-refresh --from-copy
as_new_user claude plugin list --json > "$work_dir/claude.json"
node -e '
  const plugins = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const plugin = plugins.find(p => p.id === "ai-agent-toolkit@vappcloud");
  if (!plugin || !plugin.enabled || !plugin.mcpServers["vappcloud-api"]) throw new Error("Claude Code does not have the vApp MCP");
' "$work_dir/claude.json"
as_new_user codex mcp get vappcloud-api > "$work_dir/codex.txt"
grep -F -q "url: https://api.stage.4lock.dev/mcp" "$work_dir/codex.txt"
# The refresh runs as vapp-admin and must be able to write every file of the copy.
test -z "$(find "$copy" ! -user vapp-admin -print -quit)"
# Every other account must be able to read it.
test -z "$(find "$copy" ! -perm -o=r -print -quit)"
