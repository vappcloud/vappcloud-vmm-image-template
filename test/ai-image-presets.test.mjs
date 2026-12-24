import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

// The installed-root workstation: the "both" tools on a persistent root disk, plus a local copy of
// the public ai-agent-toolkit (vApp MCP and skills). ai-toolkit-refresh.test.mjs tests the service
// that keeps this copy up to date.
const workstation = 'vmm-images/ubuntu-ai-workstation';
const installScript = `${workstation}/scripts/install-ai-toolkit.sh`;
const checkScript = `${workstation}/scripts/check-ai-toolkit.sh`;
const catalogFile = `${workstation}/assets/ai-marketplace.json`;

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

test('workstation: the toolkit is installed after the tools, then enabled, then checked', () => {
  const spec = readFileSync(`${workstation}/image.toml`, 'utf8');
  const order = [
    'script = "scripts/install-ai-agents.sh"',
    'path = "/opt/vapp/ai-marketplace/.agents/plugins/marketplace.json"\ncontent_file = "assets/ai-marketplace.json"\nmode = "0644"',
    'script = "scripts/install-ai-toolkit.sh"',
    'path = "/usr/local/bin/ai-toolkit-refresh"\ncontent_file = "scripts/ai-toolkit-refresh.sh"\nmode = "0755"',
    'path = "/etc/systemd/system/ai-toolkit-refresh.service"\ncontent_file = "assets/ai-toolkit-refresh.service"\nmode = "0644"',
    'type = "systemd-enable"\nservice = "ai-toolkit-refresh.service"',
    'script = "scripts/check-ai-toolkit.sh"',
  ].map(step => spec.indexOf(step));
  assert.ok(order.every(index => index >= 0), `a provision step is missing: ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test('workstation: the image holds one fixed commit of the public toolkit', () => {
  const script = readFileSync(installScript, 'utf8');
  assert.match(script, /^TOOLKIT_COMMIT=[0-9a-f]{40}$/m);
  assert.ok(script.includes('https://github.com/vappcloud/ai-agent-toolkit.git'));
  for (const file of [installScript, checkScript]) {
    execFileSync('sh', ['-n', file]);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\/home\/|API_KEY|auth\.json|credentials|Bearer|:latest/, file);
  }
});

test('workstation: the catalog points to the local copy, so it works offline', () => {
  const catalog = JSON.parse(readFileSync(catalogFile, 'utf8'));
  assert.equal(catalog.name, 'vappcloud');
  assert.equal(catalog.plugins.length, 1);
  assert.equal(catalog.plugins[0].name, 'ai-agent-toolkit');
  assert.deepEqual(catalog.plugins[0].source, { source: 'local', path: './ai-agent-toolkit' });
});

test('workstation: nothing is left of the old MCP setup', () => {
  for (const entry of readdirSync(workstation, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    assert.doesNotMatch(path, /ai-workstation-mcp|check-mcp-setup/);
    assert.doesNotMatch(readFileSync(path, 'utf8'), /ai-workstation-mcp|VAPP_MCP_URL|mcp add/, path);
  }
});
