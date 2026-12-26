#!/bin/sh
# Puts one fixed commit of the public ai-agent-toolkit (vApp MCP and skills) into the image. Each VM
# start moves this copy to the newest master (ai-toolkit-refresh), so the commit here only matters
# for a VM that never reached GitHub.
set -eu
umask 022
export PATH=/usr/local/bin:/usr/bin:/bin
TOOLKIT_URL=https://github.com/vappcloud/ai-agent-toolkit.git
TOOLKIT_COMMIT=d7224bd8c52175c74aba43f90893c355ebfa2cd3
copy=/opt/vapp/ai-marketplace/ai-agent-toolkit
test -s /opt/vapp/ai-marketplace/.agents/plugins/marketplace.json
git init --quiet --initial-branch=master "$copy"
git -C "$copy" remote add origin "$TOOLKIT_URL"
git -C "$copy" fetch --quiet --depth 1 origin "$TOOLKIT_COMMIT"
git -C "$copy" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$copy" rev-parse HEAD)" = "$TOOLKIT_COMMIT"
# The refresh service runs as this user. The catalog next to the copy stays owned by root.
chown -R vapp-admin: "$copy"
