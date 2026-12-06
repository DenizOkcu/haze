import { cryptoReady, opaque, EncryptedChannel, confirmationCode, devicePassword, canonicalChannelBinding, type ChannelBinding, type DeviceCredential } from './crypto.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- shared with existing browser wire handlers
type WireMessage = any;

export interface SocketTransport {
  /** Set from actual DTLS local/remote descriptions before onopen. */
  channelBinding?: ChannelBinding;
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: {data: {toString(): string}}) => void) | null;
  onclose: ((event: {code: number; reason?: string}) => void) | null;
  onerror: ((event: unknown) => void) | null;
}
/** Server liveness challenge sent over the encrypted channel; the client
 *  proves it is alive by echoing the current nonce back in `pong`. */
export type HeartbeatPing = { type: 'ping'; nonce: string };
export type HeartbeatPong = { type: 'pong'; nonce: string };
export interface SessionOptions {
  serverId: string;
  requireBinding?: boolean;
  password: string;
  credential?: DeviceCredential;
  onPending?: (code: string, expiresAt: number, remainingMs: number) => void;
  onReview?: (expiresAt: number, remainingMs: number) => void;
  onApproved?: (credential: DeviceCredential) => void;
  onError?: (message: string) => void;
  onClose?: (code: number) => void;
}

// Shared by the browser and integration tests; the server uses the independent
// OPAQUE server API. No plaintext application-message fallback exists.
export class ClientSession {
  private channel?: EncryptedChannel;
  private binding?: ChannelBinding;
  private opened = false;
  private start: ReturnType<typeof opaque.client.startLogin>;
  private password: string;
  private newPassword?: string;
  private publicKey = '';
  private code = '';
  private authorized = false;
  private listener?: (message: WireMessage) => void;
  private queue: WireMessage[] = [];
  private queuedSize = 0;
  constructor(readonly socket: SocketTransport, private readonly options: SessionOptions) {
    this.password = options.password;
    this.start = opaque.client.startLogin({ password: this.password });
    socket.onopen = () => {
      try {
        if (options.requireBinding && !socket.channelBinding) throw new Error('DTLS channel binding required');
        if (socket.channelBinding) {
          canonicalChannelBinding(socket.channelBinding);
          this.binding = { ...socket.channelBinding };
        }
        this.opened = true;
        socket.send(JSON.stringify({ type: 'hello', kind: options.credential ? 'resume' : 'pair', deviceId: options.credential?.deviceId, request: this.start.startLoginRequest }));
      } catch (error) {
        options.onError?.(error instanceof Error ? error.message : 'Invalid DTLS binding');
        socket.close(4001, 'DTLS channel binding required');
      }
    };
    socket.onmessage = event => {
      try {
        if (!this.opened) throw new Error('Transport binding not established');
        const wire = event.data.toString();
        if (wire.length > 12 * 1024 * 1024) throw new Error('Server frame too large');
        const frame = JSON.parse(wire);
        if (!this.channel) {
          if (frame.type === 'error') throw new Error(frame.message);
          if (frame.type !== 'challenge') throw new Error('OPAQUE server proof required');
          const result = opaque.client.finishLogin({ password: this.password, clientLoginState: this.start.clientLoginState, loginResponse: frame.response });
          this.password = '';
          this.start = { clientLoginState: '', startLoginRequest: '' };
          if (!result) throw new Error('Incorrect or expired pairing secret / device credential');
          if (options.credential && result.serverStaticPublicKey !== options.credential.serverPublicKey) throw new Error('Server identity changed; pair again locally');
          this.publicKey = result.serverStaticPublicKey;
          this.code = confirmationCode(result.sessionKey);
          this.channel = new EncryptedChannel(result.sessionKey, 'client', this.binding);
          socket.send(JSON.stringify({ type: 'finish', request: result.finishLoginRequest, header: this.channel.header }));
          return;
        }
        if (frame.type === 'secure') {
          this.channel.acceptHeader(frame.header);
          if (options.credential) socket.send(JSON.stringify(this.channel.seal({ type: 'ready' })));
          return;
        }
        const message = this.channel.open(frame);
        if (message.type === 'error') { options.onError?.(message.message); return; }
        // A server liveness challenge that races ahead of the first snapshot must
        // still be answered: echo the nonce before terminal authority exists.
        if (message.type === 'ping' && typeof message.nonce === 'string' && !this.authorized) {
          socket.send(JSON.stringify(this.channel.seal({ type: 'pong', nonce: message.nonce })));
          return;
        }
        if (message.type === 'pending') {
          this.newPassword = devicePassword();
          socket.send(JSON.stringify(this.channel.seal({ type: 'enroll', password: this.newPassword })));
          options.onPending?.(this.code, message.expiresAt, message.remainingMs);
          return;
        }
        if (message.type === 'review') {
          if (!this.newPassword || this.authorized || options.credential) throw new Error('Unexpected local review');
          this.code = '';
          options.onReview?.(message.expiresAt, message.remainingMs);
          return;
        }
        if (message.type === 'approved') {
          if (!this.newPassword || message.serverId !== options.serverId || !/^[a-f0-9]{32}$/.test(message.deviceId)) throw new Error('Invalid enrollment confirmation');
          const credential = { serverId: options.serverId, deviceId: message.deviceId, password: this.newPassword, serverPublicKey: this.publicKey };
          this.newPassword = undefined;
          this.authorized = true;
          options.onApproved?.(credential);
          return;
        }
        if (message.type === 'snapshot' && options.credential) this.authorized = true;
        if (!this.authorized) throw new Error('Pairing authentication required before terminal data');
        if (this.listener) this.listener(message);
        else {
          this.queuedSize += JSON.stringify(message).length;
          if (this.queuedSize > 8 * 1024 * 1024) throw new Error('Terminal consumer too slow');
          this.queue.push(message);
        }
      } catch (error) {
        options.onError?.(error instanceof Error ? error.message : 'Encrypted connection failed');
        socket.close(4001, 'Encrypted protocol validation failed');
      }
    };
    socket.onclose = event => { this.authorized = false; this.channel?.dispose(); this.channel = undefined; this.password = ''; this.newPassword = undefined; options.onClose?.(event.code); };
    socket.onerror = event => {
      options.onError?.(event instanceof Error ? event.message : 'LAN WebRTC connection failed. Check the permitted subnet, guest Wi-Fi isolation, UDP firewall rules, and local-network permissions. No relay is available.');
      socket.close();
    };
  }
  static async ready() { await cryptoReady; }
  subscribe(listener: (message: WireMessage) => void) {
    this.listener = listener;
    const queue = this.queue; this.queue = []; this.queuedSize = 0;
    for (const message of queue) listener(message);
    return () => { if (this.listener === listener) this.listener = undefined; };
  }
  send(message: unknown) {
    if (!this.authorized || !this.channel || this.socket.readyState !== 1 || this.socket.bufferedAmount > 256 * 1024) return false;
    try {
      this.socket.send(JSON.stringify(this.channel.seal(message)));
      return true;
    } catch (error) {
      // Sealing advances stream state; a failed write cannot reuse that stream.
      this.socket.close();
      throw error;
    }
  }
  close() { this.socket.close(); }
}
