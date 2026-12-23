import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertValidVersion,
  parseChecksum,
  validateArchive,
  validateArchiveEntryNames,
} from "../../cli.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const rootDir = join(testDir, "..", "..");

test("release versions reject path and shell metacharacters", () => {
  assert.equal(assertValidVersion("1.2.3-beta.1"), "1.2.3-beta.1");
  for (const value of ["latest", "1.2", "1.2.3/../../tmp", "1.2.3;touch-x", "v1.2.3", "1.2.3+build", "1.2.3-a..b"]) {
    assert.throws(() => assertValidVersion(value), /Invalid release version/);
  }
});

test("checksum parser binds a digest to the expected asset name", () => {
  const digest = "a".repeat(64);
  assert.equal(parseChecksum(`${digest}  agentmanager-v1.2.3.tar.gz\n`, "agentmanager-v1.2.3.tar.gz"), digest);
  assert.throws(
    () => parseChecksum(`${digest}  another-file.tar.gz\n`, "agentmanager-v1.2.3.tar.gz"),
    /Checksum is for/,
  );
  assert.throws(() => parseChecksum("not-a-checksum", "release.tar.gz"), /invalid/);
});

test("archive entry validation confines every entry to one versioned root", () => {
  validateArchiveEntryNames(
    ["agentmanager-v1.2.3/", "agentmanager-v1.2.3/server/dist/index.js"],
    "agentmanager-v1.2.3",
  );
  for (const entries of [
    ["../escape"],
    ["/absolute/path"],
    ["agentmanager-v1.2.3/../../escape"],
    ["agentmanager-v1.2.3\\..\\escape"],
    ["another-root/file"],
  ]) {
    assert.throws(
      () => validateArchiveEntryNames(entries, "agentmanager-v1.2.3"),
      /archive entry|Unsafe archive entry/i,
    );
  }
});

test("real archive validation accepts files and rejects symbolic links", () => {
  const workDir = mkdtempSync(join(tmpdir(), "agentmanager-archive-test-"));
  try {
    const releaseRoot = join(workDir, "agentmanager-v1.2.3");
    mkdirSync(join(releaseRoot, "server", "dist"), { recursive: true });
    writeFileSync(join(releaseRoot, "server", "dist", "index.js"), "export {};\n");
    const goodArchive = join(workDir, "good.tar.gz");
    execFileSync("tar", ["-czf", goodArchive, "-C", workDir, "agentmanager-v1.2.3"]);
    assert.equal(validateArchive(goodArchive, "1.2.3"), "agentmanager-v1.2.3");

    symlinkSync("../../outside", join(releaseRoot, "server", "escape"));
    const linkedArchive = join(workDir, "linked.tar.gz");
    execFileSync("tar", ["-czf", linkedArchive, "-C", workDir, "agentmanager-v1.2.3"]);
    assert.throws(() => validateArchive(linkedArchive, "1.2.3"), /regular files and directories/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("shell installer keeps verification and rollback gates", () => {
  const installer = readFileSync(join(rootDir, "scripts", "install.sh"), "utf8");
  assert.match(installer, /AGENTMANAGER_ARCHIVE_SHA256/);
  assert.match(installer, /ROLLBACK_ARMED=true/);
  assert.match(installer, /Installing server dependencies in staging/);
  assert.doesNotMatch(installer, /rm -rf "\$INSTALL_DIR"/);
  execFileSync("bash", ["-n", join(rootDir, "scripts", "install.sh")]);
  execFileSync("bash", ["-n", join(rootDir, "scripts", "build-archive.sh")]);
});

test('launchd restart waits for the old server before starting the replacement', () => {
  const commands = execFileSync('bash', ['-c', `
    running=1
    launchctl() {
      case "$1" in
        print) echo 'pid = 12345' ;;
        kill) echo "signal $2" ;;
        kickstart) [[ "$running" == 0 && "$2" != -k ]] || exit 1; echo start ;;
        *) exit 1 ;;
      esac
    }
    kill() { [[ "$1" == -0 && "$2" == 12345 && "$running" == 1 ]]; }
    sleep() { echo wait; running=0; }
    source "$1" restart
  `, 'test', join(rootDir, 'bin', 'agentmanager')], {encoding:'utf8'});
  assert.deepEqual(commands.trim().split('\n'), ['signal SIGTERM', 'wait', 'start']);
});

for (const healthy of [true, false]) {
  test(`deployment ${healthy ? 'removes only its own backups' : 'restores both builds after failed health checks'}`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const install = join(dir, 'install');
    const bin = join(install, 'bin');
    mkdirSync(bin, { recursive: true });
    for (const [name, result] of Object.entries({ agentmanager: 0, launchctl: 1, sleep: 0, curl: healthy ? 0 : 1 })) {
      writeFileSync(join(bin, name), `#!/bin/sh\nexit ${result}\n`, { mode: 0o755 });
    }
    mkdirSync(join(dir, 'scripts'));
    const script = join(dir, 'scripts/deploy-dev.sh');
    writeFileSync(script, readFileSync(join(rootDir, 'scripts/deploy-dev.sh')));
    for (const [part, file] of [['dashboard', 'index.html'], ['server', 'index.js']]) {
      mkdirSync(join(dir, part, 'dist'), { recursive: true });
      writeFileSync(join(dir, part, 'dist', file), '// new');
      mkdirSync(join(install, part, 'dist'), { recursive: true });
      writeFileSync(join(install, part, 'dist', file), '// old');
      mkdirSync(join(install, part, 'dist.previous-keep'));
    }
    const deploy = () => execFileSync('bash', [script], { stdio: 'pipe', env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir,
      AGENTMANAGER_BUILD_CMD: '/usr/bin/true', AGENTMANAGER_INSTALL_DIR: install,
      AGENTMANAGER_INSTALL_DEPENDENCIES: '0',
    }});
    if (healthy) deploy();
    else assert.throws(deploy, error => error.status === 1 && error.stdout.includes('health check did not remain healthy'));
    for (const [part, file] of [['dashboard', 'index.html'], ['server', 'index.js']]) {
      assert.equal(readFileSync(join(install, part, 'dist', file), 'utf8'), healthy ? '// new' : '// old');
      assert.deepEqual(readdirSync(join(install, part)).sort(), ['dist', 'dist.previous-keep']);
    }
    assert.equal(readdirSync(dir).filter(name => name.startsWith('agentmanager-deploy-backup.')).length, healthy ? 0 : 1);
  });
}

test('documented disconnect diagnostics isolate the target session and public port', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE sessions(id, status, agent_environment_id, updated_at, task);
      INSERT INTO sessions VALUES ('target','running','env','now','private'), ('other','idle','other','then','other');
      CREATE TABLE settings(key, value);
      INSERT INTO settings VALUES ('server_port','43100'), ('provider','excluded');
      PRAGMA query_only = ON;`);
    const guide = readFileSync(join(rootDir, 'docs/development-workflow.md'), 'utf8');
    const queries = guide.split('### 会话断连的只读诊断')[1].match(/```sql\n([^`]+)```/)[1].split(';').map(sql => sql.trim()).filter(Boolean);
    assert.equal(queries.length, 2);
    assert.deepEqual(db.prepare(queries[0]).all('target').map(row => ({ ...row })), [
      { status: 'running', agent_environment_id: 'env', updated_at: 'now' },
    ]);
    assert.deepEqual(db.prepare(queries[1]).all().map(row => ({ ...row })), [{ value: '43100' }]);
  } finally {
    db.close();
  }
});

test('status succeeds when the optional release check is offline', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agentmanager-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));
  const script = join(dir, 'bin', 'agentmanager');
  writeFileSync(script, readFileSync(join(rootDir, 'bin', 'agentmanager')));
  const output = execFileSync('bash', ['-c', `
    uname() { echo Darwin; }
    launchctl() { return 0; }
    curl() { return 7; }
    source "$1" status
  `, 'test', script], { encoding: 'utf8' });
  assert.match(output, /running.*launchd/);
  assert.doesNotMatch(output, /up to date/);
});
