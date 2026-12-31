import { constants } from 'node:http2';
import { PassThrough } from 'node:stream';

const sessionTimeoutMs = 30_000;
const maxSessions = 512;
const maxPackets = 30;
const maxPacketBytes = 1_000_000;
const maxBufferedBytes = 32_000_000;

const cancel = (stream) => {
  if (stream && !stream.closed && !stream.destroyed) stream.close(constants.NGHTTP2_CANCEL);
};

export function createXhttpSessions(respond) {
  const sessions = new Map();
  let bufferedBytes = 0;

  function release(session, packet) {
    session.packets.delete(packet.sequence);
    clearTimeout(packet.timer);
    packet.stopReading();
    bufferedBytes -= packet.bytes;
  }

  function close(session) {
    if (sessions.get(session.key) !== session) return;
    sessions.delete(session.key);
    clearTimeout(session.timer);
    session.input.destroy();
    cancel(session.download);
    cancel(session.upload);
    for (const packet of session.packets.values()) {
      release(session, packet);
      if (!packet.ready) cancel(packet.stream);
    }
  }

  function pump(session) {
    if (!session.download || session.writing || session.input.destroyed) return;
    const packet = session.packets.get(session.nextSequence);
    if (!packet?.ready) return;
    session.writing = true;
    session.input.write(packet.body, () => {
      if (sessions.get(session.key) !== session) return;
      release(session, packet);
      session.nextSequence += 1;
      session.writing = false;
      pump(session);
    });
  }

  function open({ key, ip, stream, method, sequence, reject }) {
    let session = sessions.get(key);
    if (!session) {
      if (sequence !== null && sequence >= maxPackets) return reject(429, 'xhttp_packet_window');
      if (sessions.size >= maxSessions) return reject(503, 'xhttp_session_limit');
      session = {
        key,
        ip,
        input: new PassThrough(),
        download: null,
        upload: null,
        mode: null,
        packets: new Map(),
        nextSequence: 0,
        writing: false,
      };
      sessions.set(key, session);
      session.timer = setTimeout(() => {
        reject(408, 'xhttp_pairing_timeout');
        close(session);
      }, sessionTimeoutMs);
      session.timer.unref();
    }
    if (session.ip !== ip) return reject(403, 'xhttp_session_ip_mismatch');

    if (method === 'GET') {
      if (session.download) return reject(409, 'xhttp_duplicate_download');
      session.download = stream;
      stream.once('close', () => close(session));
      stream.resume();
      if (session.upload || session.packets.get(0)?.ready) clearTimeout(session.timer);
      return session.input;
    }

    if (sequence === null) {
      if (session.mode) return reject(409, 'xhttp_duplicate_or_mixed_upload');
      session.mode = 'stream-up';
      session.upload = stream;
      if (session.download) clearTimeout(session.timer);
      stream.once('close', () => {
        if (!stream.readableEnded) close(session);
      });
      stream.once('end', () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      respond(stream, false);
      stream.pipe(session.input);
      return undefined;
    }

    if (session.mode === 'stream-up') return reject(409, 'xhttp_duplicate_or_mixed_upload');
    if (sequence < session.nextSequence || session.packets.has(sequence)) {
      return reject(409, 'xhttp_duplicate_packet');
    }
    if (sequence - session.nextSequence >= maxPackets) return reject(429, 'xhttp_packet_window');
    session.mode = 'packet-up';
    const packet = {
      sequence,
      stream,
      bytes: 0,
      ready: false,
    };
    const chunks = [];
    packet.stopReading = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      chunks.length = 0;
    };
    session.packets.set(sequence, packet);
    function discard(status, reason) {
      release(session, packet);
      reject(status, reason);
    }
    function onData(chunk) {
      if (packet.bytes + chunk.length > maxPacketBytes) {
        discard(413, 'xhttp_packet_too_large');
        return undefined;
      }
      if (bufferedBytes + chunk.length > maxBufferedBytes) {
        discard(503, 'xhttp_packet_buffer_limit');
        return undefined;
      }
      chunks.push(chunk);
      packet.bytes += chunk.length;
      bufferedBytes += chunk.length;
      return undefined;
    }
    function onEnd() {
      clearTimeout(packet.timer);
      packet.body = Buffer.concat(chunks, packet.bytes);
      packet.stopReading();
      packet.ready = true;
      if (sequence === 0 && session.download) clearTimeout(session.timer);
      respond(stream, false, true);
      pump(session);
    }
    packet.timer = setTimeout(() => discard(408, 'xhttp_packet_timeout'), sessionTimeoutMs);
    packet.timer.unref();
    stream.once('close', () => {
      if (!packet.ready && session.packets.get(sequence) === packet) release(session, packet);
    });
    stream.on('data', onData);
    stream.once('end', onEnd);
    return undefined;
  }

  return {
    open,
    start(key) {
      const session = sessions.get(key);
      if (session) pump(session);
    },
    stop() {
      for (const session of sessions.values()) close(session);
    },
  };
}
