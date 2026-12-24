import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The service that keeps the shared copy of ai-agent-toolkit and the two installed plugins up to
// date. The tests run the real script with a real local git remote and stand-ins for the two CLIs,
// so they need no network and no installed tool.
const workstation = 'vmm-images/ubuntu-ai-workstation';
const script = `${workstation}/scripts/ai-toolkit-refresh.sh`;
const unitFile = `${workstation}/assets/ai-toolkit-refresh.service`;
const plugin = 'ai-agent-toolkit@vappcloud';
const enabled = JSON.stringify({ installed: [{ pluginId: plugin, enabled: true }] });

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', '-C', cwd, ...args],
    { encoding: 'utf8', stdio: 'pipe' }).trim();
}

/** A remote, its clone as the shared copy, a HOME and stand-in CLIs that record their arguments. */
function machine(t, { tools = ['claude', 'codex'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ai-toolkit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [bin, home, market, remote, log] = ['bin', 'home', 'market', 'remote', 'calls.log'].map(name => join(root, name));
  const copy = join(market, 'ai-agent-toolkit');
  for (const folder of [bin, home, market, remote]) mkdirSync(folder);

  const publish = text => {
    writeFileSync(join(remote, 'SKILL.md'), text);
    git(remote, 'add', 'SKILL.md');
    git(remote, 'commit', '--quiet', '--message', text);
    return git(remote, 'rev-parse', 'HEAD');
  };
  git(remote, 'init', '--quiet');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/master');
  publish('first');
  execFileSync('git', ['clone', '--quiet', remote, copy], { stdio: 'pipe' });

  const stubs = {
    claude: `#!/bin/sh
printf '%s\\n' "claude $*" >> "$CALLS"
case "$1 $2" in
  "plugin install") [ "\${FAIL_INSTALL:-}" != claude ] ;;
  "plugin update") [ "\${FAIL_UPDATE:-}" != claude ] ;;
esac
`,
    codex: `#!/bin/sh
if [ "$1 $2 $3" = "plugin list --json" ]; then printf '%s\\n' "$CODEX_LIST"; exit 0; fi
printf '%s\\n' "codex $*" >> "$CALLS"
`,
  };
  for (const tool of tools) {
    writeFileSync(join(bin, tool), stubs[tool]);
    chmodSync(join(bin, tool), 0o755);
  }
  symlinkSync(process.execPath, join(bin, 'node'));

  return {
    remote, copy, market, publish,
    marker: agent => join(home, '.local', 'state', 'ai-toolkit', `${agent}.installed`),
    offline: () => renameSync(remote, `${remote}.gone`),
    head: () => git(copy, 'rev-parse', 'HEAD'),
    /** Records each use of git, which a person's account must not need. */
    watchGit: () => {
      writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "git $*" >> "$CALLS"\nexit 1\n`);
      chmodSync(join(bin, 'git'), 0o755);
    },
    /** Runs the service once and returns its result plus only the calls of this run. */
    start: (extra = {}, args = []) => {
      rmSync(log, { force: true });
      const result = spawnSync('/bin/sh', [script, ...args], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          PATH: `${bin}:/usr/bin:/bin`, HOME: home, CALLS: log, CODEX_LIST: enabled,
          AI_MARKETPLACE_DIR: market, AI_TOOLKIT_FETCH_SECONDS: '1', ...extra,
        },
      });
      const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
      return { status: result.status, stderr: result.stderr, calls };
    },
  };
}

const firstStart = box => [
  `claude plugin marketplace add ${box.copy}`,
  `claude plugin install ${plugin}`,
  `codex plugin marketplace add ${box.market}`,
  `codex plugin add ${plugin}`,
];
const update = [
  'claude plugin marketplace update vappcloud',
  `claude plugin update ${plugin}`,
  `codex plugin add ${plugin}`,
];

test('refresh: the first start installs from the copy, without a network', t => {
  const box = machine(t);
  box.offline();
  const run = box.start();
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, firstStart(box));
  assert.ok(existsSync(box.marker('claude')));
  assert.ok(existsSync(box.marker('codex')));
  // One line in the log, with the reason.
  assert.match(run.stderr, /^ai-toolkit-refresh: GitHub is not reachable, keeping the copy \(fatal: [^\n]+\)\n$/);
});

test('refresh: a later start takes the newest version for both agents', t => {
  const box = machine(t);
  assert.equal(box.start().status, 0);
  const newest = box.publish('second');
  const run = box.start();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(box.head(), newest);
  assert.deepEqual(run.calls, update);
});

test('refresh: a Codex plugin that the person disabled or removed stays so', t => {
  for (const installed of [[{ pluginId: plugin, enabled: false }], []]) {
    const box = machine(t);
    assert.equal(box.start().status, 0);
    box.publish('second');
    const run = box.start({ CODEX_LIST: JSON.stringify({ installed }) });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.calls, update.slice(0, 2));
  }
});

test('refresh: a Claude Code plugin that the person removed is not installed again', t => {
  const box = machine(t);
  assert.equal(box.start().status, 0);
  box.publish('second');
  const run = box.start({ FAIL_UPDATE: 'claude' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, update);
});

test('refresh: an edited file in the copy is replaced', t => {
  const box = machine(t);
  assert.equal(box.start().status, 0);
  writeFileSync(join(box.copy, 'SKILL.md'), 'edited by hand');
  box.publish('second');
  const run = box.start();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(join(box.copy, 'SKILL.md'), 'utf8'), 'second');
  assert.equal(git(box.copy, 'status', '--porcelain'), '');
});

test('refresh: lock files from a VM that stopped during a refresh do not block the next one', t => {
  const box = machine(t);
  assert.equal(box.start().status, 0);
  const newest = box.publish('second');
  for (const lock of ['index.lock', 'shallow.lock', 'HEAD.lock']) writeFileSync(join(box.copy, '.git', lock), '');
  const run = box.start();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(box.head(), newest);
});

test('refresh: a refused install is tried again at the next start', t => {
  const box = machine(t);
  const refused = box.start({ FAIL_INSTALL: 'claude' });
  assert.equal(refused.status, 1);
  assert.ok(!existsSync(box.marker('claude')));
  assert.ok(existsSync(box.marker('codex')));
  const run = box.start();
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.calls.includes(`claude plugin install ${plugin}`));
  assert.ok(existsSync(box.marker('claude')));
});

test('refresh: only touches the agents that are there', t => {
  for (const [present, absent] of [['claude', 'codex'], ['codex', 'claude']]) {
    const box = machine(t, { tools: [present] });
    const run = box.start();
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.calls.length > 0);
    assert.ok(run.calls.every(call => call.startsWith(`${present} `)), run.calls.join('\n'));
    assert.ok(existsSync(box.marker(present)));
    assert.ok(!existsSync(box.marker(absent)));
  }
});

test('refresh: without the copy it fails and touches nothing', t => {
  const box = machine(t);
  rmSync(box.copy, { recursive: true });
  const run = box.start();
  assert.equal(run.status, 1);
  assert.deepEqual(run.calls, []);
});

test('refresh: 0 seconds means no fetch', t => {
  const box = machine(t);
  const before = box.head();
  box.publish('second');
  const run = box.start({ AI_TOOLKIT_FETCH_SECONDS: '0' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(box.head(), before);
  assert.deepEqual(run.calls, firstStart(box));
});

// Another account of a shared VM: the copy belongs to vapp-admin, and only its service moves it.
test('refresh: --from-copy installs both plugins for a new home', t => {
  const box = machine(t);
  const run = box.start({}, ['--from-copy']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, firstStart(box));
  assert.ok(existsSync(box.marker('claude')));
  assert.ok(existsSync(box.marker('codex')));
});

test('refresh: --from-copy updates the plugins and never uses git', t => {
  const box = machine(t);
  assert.equal(box.start({}, ['--from-copy']).status, 0);
  const before = box.head();
  box.publish('second');
  box.watchGit();
  const run = box.start({}, ['--from-copy']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, update);
  assert.equal(readFileSync(join(box.copy, '.git', 'refs', 'heads', 'master'), 'utf8').trim(), before);
});

test('refresh: --from-copy leaves a plugin alone that the person removed', t => {
  const box = machine(t);
  assert.equal(box.start({}, ['--from-copy']).status, 0);
  const run = box.start({ CODEX_LIST: JSON.stringify({ installed: [] }), FAIL_UPDATE: 'claude' }, ['--from-copy']);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, update.slice(0, 2));
});

test('refresh: an unknown option does nothing', t => {
  const box = machine(t);
  const run = box.start({}, ['--from-cpoy']);
  assert.equal(run.status, 2);
  assert.deepEqual(run.calls, []);
});

test('refresh service: runs as the interactive user and never holds back the desktop', () => {
  const unit = readFileSync(unitFile, 'utf8');
  for (const line of ['Type=exec', 'User=vapp-admin', 'ExecStart=/usr/local/bin/ai-toolkit-refresh',
    'RuntimeMaxSec=300', 'WantedBy=multi-user.target']) {
    assert.ok(unit.split('\n').includes(line), `missing ${line}`);
  }
  const after = unit.match(/^After=(.*)$/m)[1].split(' ');
  for (const service of ['vapp-mount-data.service', 'vapp-first-boot.service']) assert.ok(after.includes(service), service);
  assert.doesNotMatch(unit, /^(Before|RequiredBy|ConditionPathIsExecutable)=|^Type=oneshot/m);
  // multi-user.target waits until this unit has started, so it must not wait for a network itself.
  assert.doesNotMatch(unit, /network-online/);
});

test('refresh: valid shell, no sign-in and no secret', () => {
  execFileSync('sh', ['-n', script]);
  for (const file of [script, unitFile]) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\/home\/|API_KEY|auth\.json|credentials|Bearer|:latest|mcp login|mcp add/, file);
  }
});
