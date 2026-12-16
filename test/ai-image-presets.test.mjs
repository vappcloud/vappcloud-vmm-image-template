import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const selections = {
  codex: { '@openai/codex': '0.164.0' },
  claude: { '@anthropic-ai/claude-code': '2.1.311' },
  both: { '@openai/codex': '0.164.0', '@anthropic-ai/claude-code': '2.1.311' },
};
for (const [preset, dependencies] of Object.entries(selections)) {
  test(`${preset}: self-contained live image and integrity-locked selection`, () => {
    const root = `vmm-images/ubuntu-ai-${preset}`;
    const spec = readFileSync(`${root}/image.toml`, 'utf8');
    assert.match(spec, /name = "ubuntu-vapp-desktop-live"/);
    assert.doesNotMatch(spec, /architecture\s*=/);
    assert.match(spec, /script = "scripts\/install-ai-agents.sh"/);
    const manifest = JSON.parse(readFileSync(`${root}/package.json`));
    const lock = JSON.parse(readFileSync(`${root}/package-lock.json`));
    assert.deepEqual(manifest.dependencies, dependencies);
    assert.deepEqual(lock.packages[''].dependencies, dependencies);
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!path) continue;
      assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//);
      assert.match(entry.integrity, /^sha512-[A-Za-z0-9+/]+=*$/);
    }
    for (const tool of Object.keys(dependencies)) {
      for (const arch of ['arm64', 'x64']) {
        const prefix = tool === '@openai/codex' ? `node_modules/@openai/codex-linux-${arch}` : `node_modules/${tool}-linux-${arch}`;
        assert.ok(lock.packages[prefix], `missing locked ${tool} ${arch}`);
      }
    }
    const script = readFileSync(`${root}/scripts/install-ai-agents.sh`, 'utf8');
    execFileSync('sh', ['-n', `${root}/scripts/install-ai-agents.sh`]);
    assert.match(script, /sha256sum --check --status/);
    assert.match(script, /dpkg --print-architecture/);
    assert.doesNotMatch(script, /uname|TARGET_ARCH/);
    assert.match(script, /--no-same-owner/);
    assert.match(script, /umask 022/);
    assert.match(script, /npm ci/);
    assert.match(script, /--ignore-scripts/);
    assert.match(script, /Unsupported AI image architecture/);
    assert.doesNotMatch(script, /\/home\/|API_KEY|auth\.json|credentials|:latest/);
    for (const [tool, binary] of [['@openai/codex', 'codex'], ['@anthropic-ai/claude-code', 'claude']]) {
      assert.equal(script.includes(`/usr/local/bin/${binary} --version`), tool in dependencies);
    }
  });
}

// The installed-root workstation: the "both" tools on a persistent root disk, plus a first-boot
// registration of the vApp MCP server. The tests below run the registration script itself, with
// stand-ins for the two CLIs, so they need no network and no installed tool.
const workstation = 'vmm-images/ubuntu-ai-workstation';
const setupScript = `${workstation}/scripts/ai-workstation-mcp-setup.sh`;
const checkScript = `${workstation}/scripts/check-mcp-setup.sh`;
const mcpEnv = `${workstation}/assets/ai-workstation-mcp.env`;
const mcpUnit = `${workstation}/assets/ai-workstation-mcp-setup.service`;
const address = 'https://mcp.example.test/mcp';

test('workstation: installed-root image with the same locked AI tools as "both"', () => {
  const spec = readFileSync(`${workstation}/image.toml`, 'utf8');
  assert.match(spec, /\[profile\]\nname = "ubuntu-vapp-desktop"\n/);
  assert.doesNotMatch(spec, /desktop-live/);
  assert.doesNotMatch(spec, /architecture\s*=/);
  for (const file of ['package.json', 'package-lock.json', 'scripts/install-ai-agents.sh']) {
    assert.ok(readFileSync(`${workstation}/${file}`).equals(readFileSync(`vmm-images/ubuntu-ai-both/${file}`)),
      `${file} must stay identical to the reviewed ubuntu-ai-both input`);
  }
});

test('workstation: the MCP setup is installed after the tools, then enabled, then checked', () => {
  const spec = readFileSync(`${workstation}/image.toml`, 'utf8');
  const order = [
    'script = "scripts/install-ai-agents.sh"',
    'path = "/etc/vapp/ai-workstation-mcp.env"',
    'path = "/usr/local/bin/ai-workstation-mcp-setup"',
    'path = "/etc/systemd/system/ai-workstation-mcp-setup.service"',
    'type = "systemd-enable"',
    'script = "scripts/check-mcp-setup.sh"',
  ].map(line => spec.indexOf(line));
  assert.ok(order.every(index => index >= 0), 'a provision step is missing');
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(spec, /type = "systemd-enable"\nservice = "ai-workstation-mcp-setup\.service"/);

  // One address, in one file, without a query or a fragment (the MCP server refuses both).
  assert.match(readFileSync(mcpEnv, 'utf8'), /^VAPP_MCP_URL=https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._~\/-]*\n$/);

  const unit = readFileSync(mcpUnit, 'utf8');
  assert.match(unit, /^Type=oneshot$/m);
  assert.match(unit, /^User=vapp-admin$/m);
  assert.match(unit, /^EnvironmentFile=\/etc\/vapp\/ai-workstation-mcp\.env$/m);
  assert.match(unit, /^ExecStart=\/usr\/local\/bin\/ai-workstation-mcp-setup$/m);
  assert.match(unit, /^After=.*vapp-mount-data\.service/m);
  assert.match(unit, /^WantedBy=multi-user\.target$/m);
  // It must never hold back the platform's own guest services.
  assert.doesNotMatch(unit, /^(Before|RequiredBy)=/m);

  for (const script of [setupScript, checkScript]) execFileSync('sh', ['-n', script]);
  for (const file of [setupScript, checkScript, mcpEnv, mcpUnit]) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\/home\/|API_KEY|auth\.json|credentials|Bearer|:latest/, file);
  }
  // No sign-in at boot, and no command that contacts the server.
  assert.doesNotMatch(readFileSync(setupScript, 'utf8'), /mcp login|codex mcp add/);
});

/** A throwaway HOME and stand-in CLIs. `claude` records its arguments; `codex` must never be run. */
function sandbox({ tools = ['claude', 'codex'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ai-workstation-'));
  const bin = join(root, 'bin');
  const home = join(root, 'home');
  const calls = join(root, 'calls.log');
  mkdirSync(bin);
  mkdirSync(home);
  const stubs = {
    claude: '#!/bin/sh\nprintf \'%s\\n\' "claude $*" >> "$CALLS"\ncase "$1 $2" in\n'
      + '  "mcp add") exit "${CLAUDE_ADD_EXIT:-0}" ;;\n  "mcp get") exit "${CLAUDE_GET_EXIT:-1}" ;;\nesac\nexit 64\n',
    codex: '#!/bin/sh\nprintf \'%s\\n\' "codex $*" >> "$CALLS"\nexit 64\n',
  };
  for (const tool of tools) {
    writeFileSync(join(bin, tool), stubs[tool]);
    chmodSync(join(bin, tool), 0o755);
  }
  const run = (url = address, extra = {}) => spawnSync('sh', [setupScript], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, CALLS: calls, ...(url === null ? {} : { VAPP_MCP_URL: url }), ...extra },
  });
  return {
    home, run,
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []),
    codexConfig: join(home, '.codex', 'config.toml'),
    marker: join(home, '.local', 'state', 'ai-workstation', 'mcp-setup.done'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('workstation setup: registers the server once for both tools', t => {
  const box = sandbox();
  t.after(box.cleanup);

  assert.equal(box.run().status, 0);
  assert.deepEqual(box.calls(), [`claude mcp add --transport http --scope user vapp ${address}`]);
  assert.equal(readFileSync(box.codexConfig, 'utf8'), `[mcp_servers.vapp]\nurl = "${address}"\n`);
  assert.ok(existsSync(box.marker));

  // A later boot changes nothing, even after the user removed the entry on purpose.
  writeFileSync(box.codexConfig, 'model = "x"\n');
  assert.equal(box.run().status, 0);
  assert.equal(box.calls().length, 1);
  assert.equal(readFileSync(box.codexConfig, 'utf8'), 'model = "x"\n');
});

test('workstation setup: keeps what is already in the Codex settings', t => {
  const kept = sandbox();
  t.after(kept.cleanup);
  mkdirSync(join(kept.home, '.codex'));
  writeFileSync(kept.codexConfig, 'model = "x"');
  assert.equal(kept.run().status, 0);
  assert.equal(readFileSync(kept.codexConfig, 'utf8'), `model = "x"\n\n[mcp_servers.vapp]\nurl = "${address}"\n`);

  const own = sandbox();
  t.after(own.cleanup);
  mkdirSync(join(own.home, '.codex'));
  writeFileSync(own.codexConfig, '[mcp_servers.vapp]\nurl = "https://other.example.test/mcp"\n');
  assert.equal(own.run().status, 0);
  assert.equal(readFileSync(own.codexConfig, 'utf8'), '[mcp_servers.vapp]\nurl = "https://other.example.test/mcp"\n');
});

test('workstation setup: only touches the tools that are installed', t => {
  const claudeOnly = sandbox({ tools: ['claude'] });
  t.after(claudeOnly.cleanup);
  assert.equal(claudeOnly.run().status, 0);
  assert.equal(claudeOnly.calls().length, 1);
  assert.ok(!existsSync(join(claudeOnly.home, '.codex')));

  const codexOnly = sandbox({ tools: ['codex'] });
  t.after(codexOnly.cleanup);
  assert.equal(codexOnly.run().status, 0);
  assert.deepEqual(codexOnly.calls(), []);
  assert.ok(existsSync(codexOnly.codexConfig));
});

test('workstation setup: a server Claude Code already has counts as done; a refusal is retried', t => {
  const present = sandbox();
  t.after(present.cleanup);
  assert.equal(present.run(address, { CLAUDE_ADD_EXIT: '1', CLAUDE_GET_EXIT: '0' }).status, 0);
  assert.ok(existsSync(present.marker));

  const refused = sandbox();
  t.after(refused.cleanup);
  assert.notEqual(refused.run(address, { CLAUDE_ADD_EXIT: '1', CLAUDE_GET_EXIT: '1' }).status, 0);
  assert.ok(!existsSync(refused.marker));
  assert.equal(refused.run().status, 0);
  assert.ok(existsSync(refused.marker));
  assert.equal(readFileSync(refused.codexConfig, 'utf8'), `[mcp_servers.vapp]\nurl = "${address}"\n`);
});

test('workstation setup: refuses an address it cannot write safely', t => {
  for (const url of [null, '', 'mcp.example.test/mcp', 'ftp://mcp.example.test/mcp', 'https://',
    'https://mcp.example.test/mcp?x=1', 'https://mcp.example.test/mcp#x', 'https://mcp.example.test/mcp"\n[evil]',
    'https://mcp.example.test/m cp', 'https://mcp.example.test/$(id)']) {
    const box = sandbox();
    t.after(box.cleanup);
    assert.equal(box.run(url).status, 2, `accepted ${JSON.stringify(url)}`);
    assert.deepEqual(box.calls(), []);
    assert.ok(!existsSync(box.codexConfig));
    assert.ok(!existsSync(box.marker));
  }
});
