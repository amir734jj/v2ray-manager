import { constants, type ServerHttp2Stream } from 'node:http2';
import { PassThrough } from 'node:stream';
import { REJECTION_REASON, XHTTP_MODE, type XhttpMode } from '../shared';

const sessionTimeoutMs = 30_000;
const maxSessions = 512;
const maxPackets = 30;
const maxPacketBytes = 1_000_000;
const maxBufferedBytes = 32_000_000;

const cancel = (stream: ServerHttp2Stream | null | undefined) => {
  if (stream && !stream.closed && !stream.destroyed) stream.close(constants.NGHTTP2_CANCEL);
};

type XhttpPacket = {
  sequence: number;
  stream: ServerHttp2Stream;
  bytes: number;
  ready: boolean;
  timer?: NodeJS.Timeout;
  body?: Buffer;
  stopReading: () => void;
};

type XhttpSession = {
  key: string;
  ip: string | null;
  input: PassThrough;
  download: ServerHttp2Stream | null;
  upload: ServerHttp2Stream | null;
  mode: XhttpMode | null;
  packets: Map<number, XhttpPacket>;
  nextSequence: number;
  writing: boolean;
  timer?: NodeJS.Timeout;
};

type XhttpSessionsRespond = (stream: ServerHttp2Stream, download: boolean, endStream?: boolean) => void;

type OpenSessionOptions = {
  key: string;
  ip: string | null;
  stream: ServerHttp2Stream;
  method: string | undefined;
  sequence: number | null;
  reject: (status: number, reason: string) => undefined;
};

export function createXhttpSessions(respond: XhttpSessionsRespond) {
  const sessions = new Map<string, XhttpSession>();
  let bufferedBytes = 0;

  function release(session: XhttpSession, packet: XhttpPacket) {
    session.packets.delete(packet.sequence);
    clearTimeout(packet.timer);
    packet.stopReading();
    bufferedBytes -= packet.bytes;
  }

  function close(session: XhttpSession) {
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

  function pump(session: XhttpSession) {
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

  function open({ key, ip, stream, method, sequence, reject }: OpenSessionOptions) {
    let session = sessions.get(key);
    if (!session) {
      if (sequence !== null && sequence >= maxPackets) return reject(429, REJECTION_REASON.XHTTP_PACKET_WINDOW);
      if (sessions.size >= maxSessions) return reject(503, REJECTION_REASON.XHTTP_SESSION_LIMIT);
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
      const created = session;
      session.timer = setTimeout(() => {
        reject(408, REJECTION_REASON.XHTTP_PAIRING_TIMEOUT);
        close(created);
      }, sessionTimeoutMs);
      session.timer.unref();
    }
    if (session.ip !== ip) return reject(403, REJECTION_REASON.XHTTP_SESSION_IP_MISMATCH);
    const current = session;

    if (method === 'GET') {
      if (session.download) return reject(409, REJECTION_REASON.XHTTP_DUPLICATE_DOWNLOAD);
      session.download = stream;
      stream.once('close', () => close(session));
      stream.resume();
      if (session.upload || session.packets.get(0)?.ready) clearTimeout(session.timer);
      return session.input;
    }

    if (sequence === null) {
      if (session.mode) return reject(409, REJECTION_REASON.XHTTP_DUPLICATE_OR_MIXED_UPLOAD);
      session.mode = XHTTP_MODE.STREAM_UP;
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

    if (session.mode === XHTTP_MODE.STREAM_UP) return reject(409, REJECTION_REASON.XHTTP_DUPLICATE_OR_MIXED_UPLOAD);
    if (sequence < session.nextSequence || session.packets.has(sequence)) {
      return reject(409, REJECTION_REASON.XHTTP_DUPLICATE_PACKET);
    }
    if (sequence - session.nextSequence >= maxPackets) return reject(429, REJECTION_REASON.XHTTP_PACKET_WINDOW);
    session.mode = XHTTP_MODE.PACKET_UP;
    const packet: XhttpPacket = {
      sequence,
      stream,
      bytes: 0,
      ready: false,
      stopReading: () => {},
    };
    const chunks: Buffer[] = [];
    packet.stopReading = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      chunks.length = 0;
    };
    session.packets.set(sequence, packet);
    function discard(status: number, reason: string) {
      release(current, packet);
      reject(status, reason);
    }
    function onData(chunk: Buffer) {
      if (packet.bytes + chunk.length > maxPacketBytes) {
        discard(413, REJECTION_REASON.XHTTP_PACKET_TOO_LARGE);
        return undefined;
      }
      if (bufferedBytes + chunk.length > maxBufferedBytes) {
        discard(503, REJECTION_REASON.XHTTP_PACKET_BUFFER_LIMIT);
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
      if (sequence === 0 && current.download) clearTimeout(current.timer);
      respond(stream, false, true);
      pump(current);
    }
    packet.timer = setTimeout(() => discard(408, REJECTION_REASON.XHTTP_PACKET_TIMEOUT), sessionTimeoutMs);
    packet.timer.unref();
    stream.once('close', () => {
      if (!packet.ready && current.packets.get(sequence) === packet) release(current, packet);
    });
    stream.on('data', onData);
    stream.once('end', onEnd);
    return undefined;
  }

  return {
    open,
    stats() {
      let packets = 0;
      for (const session of sessions.values()) packets += session.packets.size;
      return {
        sessions: sessions.size,
        packets,
        bufferedBytes,
      };
    },
    start(key: string) {
      const session = sessions.get(key);
      if (session) pump(session);
    },
    stop() {
      for (const session of sessions.values()) close(session);
    },
  };
}
