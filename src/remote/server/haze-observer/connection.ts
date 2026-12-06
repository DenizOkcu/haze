import { createConnection } from 'node:net';
import { HazeObserver } from './runtime.js';
import { MAX_OBSERVER_FRAME_BYTES, type ObserverMessage } from '../../shared/observer.js';

const MAX_QUEUE_BYTES = 1024 * 1024;
/** Each NDJSON frame is {token, message}; token is only used on the private local IPC channel. */
function connectObserver(path: string, token: string): { emit: (message: ObserverMessage) => void; close: () => void } {
  const socket = createConnection({path});
  let closed = false, connected = false, blocked = false, bytes = 0;
  const queue: Buffer[] = [];
  const close = () => { closed = true; queue.length = 0; bytes = 0; socket.destroy(); };
  const flush = () => {
    if (!connected || closed || blocked) return;
    while (queue.length && !blocked) {
      const frame = queue.shift()!; bytes -= frame.length;
      blocked = !socket.write(frame);
    }
  };
  socket.unref();
  socket.on('connect', () => { connected = true; flush(); });
  socket.on('drain', () => { blocked = false; flush(); });
  socket.on('error', close); socket.on('close', close);
  return { close, emit(message) {
    if (closed) return;
    const frame = Buffer.from(JSON.stringify({token, message}) + '\n');
    if (frame.length > MAX_OBSERVER_FRAME_BYTES || bytes + frame.length + socket.writableLength > MAX_QUEUE_BYTES) { close(); return; }
    queue.push(frame); bytes += frame.length; flush();
  }};
}

let observer: HazeObserver | undefined;

// Called before Haze starts loading providers or tools. Keep the token out of
// the inherited environment of agent-owned processes.
export function initializeRemoteObserver() {
  const path = process.env.HAZE_REMOTE_OBSERVER_SOCKET;
  const token = process.env.HAZE_REMOTE_OBSERVER_TOKEN;
  delete process.env.HAZE_REMOTE_OBSERVER_SOCKET;
  delete process.env.HAZE_REMOTE_OBSERVER_TOKEN;
  if (!path || !token || token.length > 1024) return;
  const transport = connectObserver(path, token);
  observer = new HazeObserver(transport.emit);
  transport.emit({type: 'observer-status', status: 'ready'});
}

export function remoteObserver(): HazeObserver | undefined {
  return observer;
}
