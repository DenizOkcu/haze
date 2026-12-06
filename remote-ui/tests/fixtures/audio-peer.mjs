// End-to-end fixture: real werift ICE/DTLS/SRTP connection, browser-shaped answer
// (no a=ssrc line), microphone attached after negotiation via replaceTrack.
// Prints PASS/FAIL and exits; werift leaves ref'd handles after close, so the
// process must exit explicitly instead of draining the event loop.
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket } from 'werift';
import { attachAudioDelivery } from '../../../src/remote/server/webrtc.js';

const codec = new RTCRtpCodecParameters({ mimeType: 'audio/PCMU', clockRate: 8000, channels: 1, payloadType: 0 });
const host = new RTCPeerConnection({ iceServers: [], iceLite: true, codecs: { audio: [codec] } });
const delivered = [];
let failure;
host.createDataChannel('terminal', { ordered: true });
host.addTransceiver('audio', { direction: 'recvonly' });
attachAudioDelivery(host, () => true, payload => delivered.push(payload));
const browser = new RTCPeerConnection({ iceServers: [], codecs: { audio: [codec] } });
const mic = new MediaStreamTrack({ kind: 'audio' });
const connected = pc => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`connection timed out (${pc.connectionState})`)), 10_000);
  const check = () => { if (pc.connectionState === 'connected') { clearTimeout(timer); resolve(); } };
  pc.onconnectionstatechange = check; check();
});
try {
  await host.setLocalDescription(await host.createOffer());
  await browser.setRemoteDescription(host.localDescription);
  await browser.setLocalDescription(await browser.createAnswer());
  // Browser-shaped answer: strip every a=ssrc line a browser would omit.
  const stripped = browser.localDescription.sdp.split(/\r?\n/).filter(line => !/^a=ssrc/i.test(line)).join('\r\n');
  await host.setRemoteDescription({ type: 'answer', sdp: stripped });
  await Promise.all([connected(host), connected(browser)]);
  await browser.getSenders()[0].replaceTrack(mic);
  const frame = Buffer.alloc(160, 0xff);
  for (let i = 0; i < 10; i++) {
    // Unregistered SSRC exactly as a browser replaceTrack sender emits.
    const packet = new RtpPacket(new RtpHeader({ payloadType: 0, ssrc: 12345, sequenceNumber: i, timestamp: i * 160 }), Buffer.from(frame));
    mic.writeRtp(packet.serialize());
  }
  const deadline = Date.now() + 5000;
  while (!delivered.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  if (!delivered.length) throw new Error(`no PCMU payload delivered without SDP ssrc (received ${delivered.length})`);
  if (delivered.some(payload => !payload.length || payload.length > 1600)) throw new Error('delivered payload out of bounds');
  if (Buffer.compare(delivered[0].subarray(0, frame.length), frame) !== 0) throw new Error('delivered payload content mismatch');
  console.log(`PASS ${delivered.length} payloads`);
} catch (error) {
  failure = error;
  console.log(`FAIL ${error instanceof Error ? error.message : String(error)}`);
} finally {
  mic.stop();
  for (const pc of [host, browser]) for (const transceiver of pc.getTransceivers()) transceiver.stop();
  await Promise.allSettled([host.close(), browser.close()]);
  process.exit(failure ? 1 : 0);
}
