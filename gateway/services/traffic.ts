import lodash from 'lodash';
import { DateTime } from 'luxon';

export type TrafficSocket = {
  readonly bytesRead: number;
  readonly bytesWritten: number;
  once(event: 'close', listener: () => void): unknown;
};

export type TrafficRates = {
  intervalSeconds: number | null;
  uploadBytesPerSecond: number | null;
  downloadBytesPerSecond: number | null;
};

export type TrafficTotals = {
  uploadBytes: number;
  downloadBytes: number;
};

export type TrafficMeterSnapshot = TrafficTotals & TrafficRates;

export type TrafficMeasurement = { snapshot: () => TrafficMeterSnapshot };

export type TrafficDetails = TrafficRates & {
  sampledUploadBytes: number;
  sampledDownloadBytes: number;
};

export type ProtocolTransport = { protocol: string; transport: string; subscriptionName: string | null };

export type GroupSnapshot = {
  openTunnels: number;
  activeProtocolTransports: ProtocolTransport[];
  connectedSince: string | null;
  lastConnectedSince: string | null;
  lastTrafficAt: string | null;
  traffic: TrafficMeterSnapshot;
};

export type TrafficTrackOptions = {
  groupId?: string;
  connectedAt?: string;
  protocol?: string;
  transport?: string;
  subscriptionName?: string;
};

type SocketBaseline = {
  upload: number;
  download: number;
  protocol?: string;
  transport?: string;
  subscriptionName?: string;
  group?: TrafficGroup;
  connectedAt?: string;
  observedUploadBytes: number;
  observedDownloadBytes: number;
  details?: TrafficDetails;
};

type TrafficGroup = {
  sockets: Map<TrafficSocket, SocketBaseline>;
  closedUploadBytes: number;
  closedDownloadBytes: number;
  previousUploadBytes: number;
  previousDownloadBytes: number;
  sampledUploadBytes: number;
  sampledDownloadBytes: number;
  lastTrafficAt: string | null;
  lastConnectedSince: string | null;
  rate: TrafficRates;
};

type TrafficMeterOptions = {
  now?: () => number;
  wallNow?: () => number;
  upstream?: boolean;
};

function emptyRates(): TrafficRates {
  return { intervalSeconds: null, uploadBytesPerSecond: null, downloadBytesPerSecond: null };
}

export function createTrafficMeter({
  now = () => performance.now(),
  wallNow = () => DateTime.now().toMillis(),
  upstream = false,
}: TrafficMeterOptions = {}) {
  const sockets = new Map<TrafficSocket, SocketBaseline>();
  const groups = new Map<string, TrafficGroup>();
  const uploadCounter: 'bytesRead' | 'bytesWritten' = upstream ? 'bytesWritten' : 'bytesRead';
  const downloadCounter: 'bytesRead' | 'bytesWritten' = upstream ? 'bytesRead' : 'bytesWritten';
  let closedUploadBytes = 0;
  let closedDownloadBytes = 0;
  let previousUploadBytes = 0;
  let previousDownloadBytes = 0;
  let sampledAt = now();
  let rate: TrafficRates = emptyRates();

  function socketTotals(socket: TrafficSocket, baseline: SocketBaseline): TrafficTotals {
    return {
      uploadBytes: socket[uploadCounter] - baseline.upload,
      downloadBytes: socket[downloadCounter] - baseline.download,
    };
  }

  function totals(): TrafficTotals {
    let uploadBytes = closedUploadBytes;
    let downloadBytes = closedDownloadBytes;
    for (const [socket, baseline] of sockets) {
      const current = socketTotals(socket, baseline);
      uploadBytes += current.uploadBytes;
      downloadBytes += current.downloadBytes;
    }
    return { uploadBytes, downloadBytes };
  }

  function groupTotals(group: TrafficGroup): TrafficTotals {
    let uploadBytes = group.closedUploadBytes;
    let downloadBytes = group.closedDownloadBytes;
    for (const [socket, baseline] of group.sockets) {
      const current = socketTotals(socket, baseline);
      uploadBytes += current.uploadBytes;
      downloadBytes += current.downloadBytes;
    }
    return { uploadBytes, downloadBytes };
  }

  function observeGroupTraffic(baseline: SocketBaseline, current: TrafficTotals, observedAt: string) {
    if (!baseline.group) return;
    if (
      current.uploadBytes !== baseline.observedUploadBytes ||
      current.downloadBytes !== baseline.observedDownloadBytes
    ) {
      baseline.group.lastTrafficAt = observedAt;
    }
    baseline.observedUploadBytes = current.uploadBytes;
    baseline.observedDownloadBytes = current.downloadBytes;
  }

  function track(
    socket: TrafficSocket,
    bufferedBytes = 0,
    detailed = false,
    { groupId, connectedAt, protocol, transport, subscriptionName }: TrafficTrackOptions = {},
  ): TrafficMeasurement | undefined {
    const baseline: SocketBaseline = {
      upload: socket[uploadCounter] - (upstream ? 0 : bufferedBytes),
      download: socket[downloadCounter] - (upstream ? bufferedBytes : 0),
      protocol,
      transport,
      subscriptionName,
      observedUploadBytes: 0,
      observedDownloadBytes: 0,
    };
    if (groupId) {
      let group = groups.get(groupId);
      if (!group) {
        group = {
          sockets: new Map(),
          closedUploadBytes: 0,
          closedDownloadBytes: 0,
          previousUploadBytes: 0,
          previousDownloadBytes: 0,
          sampledUploadBytes: 0,
          sampledDownloadBytes: 0,
          lastTrafficAt: null,
          lastConnectedSince: null,
          rate: emptyRates(),
        };
        groups.set(groupId, group);
      }
      baseline.group = group;
      baseline.connectedAt = connectedAt ?? DateTime.fromMillis(wallNow(), { zone: 'utc' }).toISO()!;
      if (group.sockets.size === 0) group.lastConnectedSince = baseline.connectedAt;
      group.sockets.set(socket, baseline);
    }
    let details: TrafficDetails | undefined;
    if (detailed) {
      details = {
        sampledUploadBytes: 0,
        sampledDownloadBytes: 0,
        intervalSeconds: null,
        uploadBytesPerSecond: null,
        downloadBytesPerSecond: null,
      };
      baseline.details = details;
    }
    sockets.set(socket, baseline);
    socket.once('close', () => {
      const current = socketTotals(socket, baseline);
      if (baseline.group) {
        if (baseline.group.sockets.size === 1) baseline.group.lastConnectedSince = baseline.connectedAt ?? null;
        observeGroupTraffic(baseline, current, DateTime.fromMillis(wallNow(), { zone: 'utc' }).toISO()!);
        baseline.group.closedUploadBytes += current.uploadBytes;
        baseline.group.closedDownloadBytes += current.downloadBytes;
        baseline.group.sockets.delete(socket);
      }
      closedUploadBytes += current.uploadBytes;
      closedDownloadBytes += current.downloadBytes;
      sockets.delete(socket);
    });
    if (details) {
      const measurement = details;
      return {
        snapshot: () => ({
          ...socketTotals(socket, baseline),
          intervalSeconds: measurement.intervalSeconds,
          uploadBytesPerSecond: measurement.uploadBytesPerSecond,
          downloadBytesPerSecond: measurement.downloadBytesPerSecond,
        }),
      };
    }
    return undefined;
  }

  function sample() {
    const currentTime = now();
    const intervalSeconds = (currentTime - sampledAt) / 1000;
    if (intervalSeconds <= 0) return;
    let uploadBytes = closedUploadBytes;
    let downloadBytes = closedDownloadBytes;
    for (const group of groups.values()) {
      group.sampledUploadBytes = group.closedUploadBytes;
      group.sampledDownloadBytes = group.closedDownloadBytes;
    }
    const observedAt = DateTime.fromMillis(wallNow(), { zone: 'utc' }).toISO()!;
    for (const [socket, baseline] of sockets) {
      const current = socketTotals(socket, baseline);
      uploadBytes += current.uploadBytes;
      downloadBytes += current.downloadBytes;
      if (baseline.group) {
        baseline.group.sampledUploadBytes += current.uploadBytes;
        baseline.group.sampledDownloadBytes += current.downloadBytes;
      }
      observeGroupTraffic(baseline, current, observedAt);
      if (baseline.details) {
        const { details } = baseline;
        details.intervalSeconds = intervalSeconds;
        details.uploadBytesPerSecond = (current.uploadBytes - details.sampledUploadBytes) / intervalSeconds;
        details.downloadBytesPerSecond = (current.downloadBytes - details.sampledDownloadBytes) / intervalSeconds;
        details.sampledUploadBytes = current.uploadBytes;
        details.sampledDownloadBytes = current.downloadBytes;
      }
    }
    rate = {
      intervalSeconds,
      uploadBytesPerSecond: (uploadBytes - previousUploadBytes) / intervalSeconds,
      downloadBytesPerSecond: (downloadBytes - previousDownloadBytes) / intervalSeconds,
    };
    for (const group of groups.values()) {
      group.rate = {
        intervalSeconds,
        uploadBytesPerSecond: (group.sampledUploadBytes - group.previousUploadBytes) / intervalSeconds,
        downloadBytesPerSecond: (group.sampledDownloadBytes - group.previousDownloadBytes) / intervalSeconds,
      };
      group.previousUploadBytes = group.sampledUploadBytes;
      group.previousDownloadBytes = group.sampledDownloadBytes;
    }
    sampledAt = currentTime;
    previousUploadBytes = uploadBytes;
    previousDownloadBytes = downloadBytes;
  }

  function groupSnapshot(id: string): GroupSnapshot {
    const group = groups.get(id);
    const baselines: SocketBaseline[] = Array.from(group?.sockets.values() ?? []);
    const connectedSince = lodash.minBy(baselines, 'connectedAt')?.connectedAt ?? null;
    const activeProtocolTransports: ProtocolTransport[] = lodash.sortBy(
      lodash.uniqBy(
        lodash.compact(
          lodash.map(baselines, (baseline) =>
            baseline.protocol && baseline.transport
              ? {
                  protocol: baseline.protocol,
                  transport: baseline.transport,
                  subscriptionName: baseline.subscriptionName ?? null,
                }
              : null,
          ),
        ),
        (item) => `${item.protocol}:${item.transport}:${item.subscriptionName ?? ''}`,
      ),
      ['protocol', 'transport'],
    );
    const traffic: TrafficMeterSnapshot = group
      ? { ...groupTotals(group), ...group.rate }
      : {
          uploadBytes: 0,
          downloadBytes: 0,
          intervalSeconds: rate.intervalSeconds,
          uploadBytesPerSecond: rate.intervalSeconds === null ? null : 0,
          downloadBytesPerSecond: rate.intervalSeconds === null ? null : 0,
        };
    return {
      openTunnels: group?.sockets.size ?? 0,
      activeProtocolTransports,
      connectedSince,
      lastConnectedSince: connectedSince ?? group?.lastConnectedSince ?? null,
      lastTrafficAt: group?.lastTrafficAt ?? null,
      traffic,
    };
  }

  return {
    track,
    sample,
    groupSnapshot,
    rates: (): TrafficRates => ({ ...rate }),
    snapshot: (): TrafficMeterSnapshot => ({ ...totals(), ...rate }),
  };
}

export type TrafficMeter = ReturnType<typeof createTrafficMeter>;
