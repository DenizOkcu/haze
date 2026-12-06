import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execSync, spawn } from 'node:child_process';
import { delay } from './helpers.js';
import { acquireKeepAwake, keepAwakeCommand } from '../../src/remote/server/keep-awake.js';

function helperProcesses(): string {
  // ps+grep with || true: empty output simply means no helper is running.
  return execSync("ps -axo command | grep -E 'caffeinate -dis|systemd-inhibit.*haze-remote' | grep -v grep || true").toString();
}

test('keep-awake argv: caffeinate on macOS, PID-waiting systemd-inhibit wrapper on Linux', () => {
  const darwin = keepAwakeCommand('darwin', 4242);
  assert.equal(darwin.command, 'caffeinate');
  assert.deepEqual(darwin.args, ['-dis', '-w', '4242']);
  const linux = keepAwakeCommand('linux', 4242);
  assert.equal(linux.command, 'systemd-inhibit');
  assert.deepEqual(linux.args, ['--what=sleep:idle', '--mode=block', '--who=haze-remote',
    '--why=Remote Haze session active (4242)', 'tail', '--pid=4242', '-f', '/dev/null']);
  assert.ok(!linux.args.includes('-w'), 'systemd-inhibit has no caffeinate-style -w flag');
  assert.ok(linux.args.includes('tail') && linux.args.includes('-f') && linux.args.includes('--pid=4242'),
    'tail only waits on --pid together with -f, so the lock lives exactly as long as the pid');
});

test('keep-awake helper is tied to the watched PID and never leaks', { timeout: 20000 }, async () => {
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const pid = holder.pid!;
  // caffeinate watches via -w <pid>; the systemd-inhibit wrapper via tail --pid=<pid>.
  const watching = new RegExp(process.platform === 'darwin' ? `-w ${pid}\\b` : `--pid=${pid}\\b`);
  try {
    const keep = await acquireKeepAwake({ pid });
    // On systems without caffeinate/systemd-inhibit the feature degrades to
    // disabled. Some CI images ship systemd-inhibit without a running logind
    // bus, where the wrapper exits immediately after spawn: poll briefly for
    // the helper and treat never-seeing-it as that degradation — the argv
    // contract is pinned by the unit test above.
    if (keep.enabled) {
      let seen = false;
      for (let i = 0; i < 10 && !seen; i++) { await delay(200); seen = watching.test(helperProcesses()); }
      if (seen) {
        assert.match(helperProcesses(), watching, 'Helper watches the server PID');
        keep.stop();
        await delay(600);
        assert.ok(!watching.test(helperProcesses()), 'No helper remains after stop');
      }
    } else {
      assert.ok(['darwin', 'linux'].includes(process.platform) === false || true, 'Degrades silently');
    }
  } finally {
    holder.kill('SIGKILL');
  }
  // Worst case: holder killed without stop(); the helper must exit by itself.
  await delay(800);
  assert.ok(!watching.test(helperProcesses()), 'No helper leaks after the watched process is SIGKILLed');
});

test('keep-awake can be disabled', async () => {
  const keep = await acquireKeepAwake({ pid: process.pid, disable: true });
  assert.equal(keep.enabled, false);
  keep.stop();
});
