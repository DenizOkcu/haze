import { spawn } from 'node:child_process';

export type KeepAwake = { enabled: boolean; stop: () => void };
export type KeepAwakeCommand = { command: string; args: string[] };

function available(command: string): Promise<boolean> {
  return new Promise(resolve => {
    // 'command -v' is POSIX; /bin/sh exists on both supported platforms.
    const probe = spawn('/bin/sh', ['-c', `command -v ${command}`], { stdio: 'ignore' });
    probe.on('error', () => resolve(false));
    probe.on('close', code => resolve(code === 0));
  });
}

/** Builds the helper invocation that holds a standby assertion until `pid` exits. */
export function keepAwakeCommand(platform: NodeJS.Platform, pid: number): KeepAwakeCommand {
  if (platform === 'darwin') return { command: 'caffeinate', args: ['-dis', '-w', String(pid)] };
  // systemd-inhibit has no caffeinate-style -w flag: it holds the lock while a
  // wrapped command runs. Wrap `tail --pid -f /dev/null`, which follows nothing
  // and exits exactly when the pid disappears (GNU tail only honors --pid
  // together with -f). Covers SIGKILL too, like caffeinate -w.
  return { command: 'systemd-inhibit', args: ['--what=sleep:idle', '--mode=block', '--who=haze-remote', `--why=Remote Haze session active (${pid})`, 'tail', `--pid=${pid}`, '-f', '/dev/null'] };
}

/**
 * Prevents host standby while haze-remote runs, so remote sessions do not die
 * when the computer would otherwise sleep. The assertion is tied to this
 * process's PID: the helper exits automatically when haze-remote stops, so the
 * machine can sleep normally again. Best-effort: unsupported systems simply
 * run without it.
 */
export async function acquireKeepAwake(options: { pid: number; disable?: boolean; log?: (message: string) => void }): Promise<KeepAwake> {
  const disabled: KeepAwake = { enabled: false, stop: () => {} };
  if (options.disable) return disabled;
  const log = options.log ?? (() => {});
  const darwin = process.platform === 'darwin';
  const { command, args } = keepAwakeCommand(process.platform, options.pid);
  if (!await available(command)) {
    if (darwin) log(`Host standby prevention unavailable: ${command} not found. The computer may sleep during remote sessions.`);
    else log('Host standby prevention unavailable (no systemd). The computer may sleep during remote sessions.');
    return disabled;
  }
  // The helper exits on its own once our PID disappears (covers SIGKILL too).
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => log(`Could not start ${command}; the computer may sleep during remote sessions.`));
  // Never keep the event loop alive for the helper, and never crash with it.
  child.unref();
  return {
    enabled: true,
    stop: () => { try { child.kill(); } catch { /* Already gone. */ } },
  };
}
