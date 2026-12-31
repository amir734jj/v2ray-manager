import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import createGlobe, { type COBEOptions, type Globe, type Marker } from 'cobe';
import lodash from 'lodash';
import { IP_DETAILS_STATUS } from '@v2ray-manager/gateway/shared';

const ROTATION_SPEED = 0.0025;
const MIN_THETA = -1.2;
const MAX_THETA = 1.2;
const DEFAULT_PHI = -1.8;
const DEFAULT_THETA = 0.3;
const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 1.35;
const FIT_MARGIN = 0.9;
const FIT_COVERAGE = 0.9;
const MIN_FIT_CAP_RADIUS = 0.35;
const MAX_FIT_CAP_RADIUS = Math.PI / 2 - 0.1;
const MAP_SAMPLES_AT_1X = 16000;

type ClientGroupLocation = {
  status: string;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  countryCode?: string | null;
  latitude?: number | null;
  longitude?: number | null;
};

type ClientGroup = {
  active: number;
  ipDetails?: ClientGroupLocation | null;
};

type LocatedDetails = ClientGroupLocation & { latitude: number; longitude: number };

type Place = {
  key: string;
  location: [number, number];
  label: string;
  countryCode: string | null | undefined;
  active: number;
  ips: number;
};

type PlacesSummary = {
  places: Place[];
  markers: Marker[];
  activeSockets: number;
  unlocatedSockets: number;
};

type GlobeMapProps = {
  clientGroups?: ClientGroup[];
};

// cobe's phi rotates around the vertical axis; this value brings a longitude to the front of the globe.
function phiForLongitude(longitude: number): number {
  return -Math.PI / 2 - (longitude * Math.PI) / 180;
}

// cobe's theta tilts the globe; this value brings a latitude to the vertical centre.
function thetaForLatitude(latitude: number): number {
  return lodash.clamp((latitude * Math.PI) / 180, MIN_THETA, MAX_THETA);
}

// More samples keep the land dots fine-grained as the globe zooms in.
function mapSamplesFor(zoom: number): number {
  return Math.round(MAP_SAMPLES_AT_1X * zoom * zoom);
}

function angularDistance(from: [number, number], to: [number, number]): number {
  const lat1 = (from[0] * Math.PI) / 180;
  const lat2 = (to[0] * Math.PI) / 180;
  const deltaLat = lat2 - lat1;
  const deltaLon = ((to[1] - from[1]) * Math.PI) / 180;
  const h = Math.sin(deltaLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Zooms just enough to fit the locations covering most active sockets around the largest cluster. Outliers that
// account for less than the remaining share stay off-screen so a dominant region can be shown in detail.
function fitZoomFor(places: Place[]): number {
  const hub = places[0];
  if (!hub) return MIN_ZOOM;
  const total = lodash.sumBy(places, 'active');
  const core: Place[] = [];
  let covered = 0;
  for (const place of places) {
    core.push(place);
    covered += place.active;
    if (total > 0 && covered / total >= FIT_COVERAGE) break;
  }
  const spread =
    lodash.max(lodash.map(core, (place: Place): number => angularDistance(hub.location, place.location))) ?? 0;
  const capRadius = lodash.clamp(spread * FIT_MARGIN, MIN_FIT_CAP_RADIUS, MAX_FIT_CAP_RADIUS);
  return lodash.clamp(1 / Math.sin(capRadius), MIN_ZOOM, MAX_ZOOM);
}

function hasCoordinates(details: ClientGroupLocation | null | undefined): details is LocatedDetails {
  return (
    details?.status === IP_DETAILS_STATUS.READY &&
    typeof details.latitude === 'number' &&
    Number.isFinite(details.latitude) &&
    typeof details.longitude === 'number' &&
    Number.isFinite(details.longitude)
  );
}

function locationLabel(details: ClientGroupLocation): string {
  return lodash.join(lodash.compact([details.city, details.region, details.country]), ', ') || 'Unknown location';
}

function collectPlaces(clientGroups: ClientGroup[], zoom: number): PlacesSummary {
  const places = new Map<string, Place>();
  let activeSockets = 0;
  let locatedSockets = 0;
  for (const group of clientGroups) {
    activeSockets += group.active;
    const details = group.ipDetails;
    if (hasCoordinates(details)) {
      locatedSockets += group.active;
      const key = `${details.latitude.toFixed(1)},${details.longitude.toFixed(1)}`;
      const place: Place = places.get(key) ?? {
        key,
        location: [details.latitude, details.longitude],
        label: locationLabel(details),
        countryCode: details.countryCode,
        active: 0,
        ips: 0,
      };
      place.active += group.active;
      place.ips += 1;
      places.set(key, place);
    }
  }
  const sorted: Place[] = lodash.orderBy(Array.from(places.values()), ['active', 'label'], ['desc', 'asc']);
  return {
    places: sorted,
    // cobe draws markers in zoomed globe space, so divide by zoom to keep their on-screen size stable.
    markers: lodash.map(sorted, (place: Place): Marker => ({
      location: place.location,
      size: lodash.clamp(0.045 + Math.log10(place.active + 1) * 0.035, 0.045, 0.11) / zoom,
    })),
    activeSockets,
    unlocatedSockets: Math.max(0, activeSockets - locatedSockets),
  };
}

export default function GlobeMap({ clientGroups = [] }: GlobeMapProps) {
  const wrapper = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const globe = useRef<Globe | null>(null);
  const phi = useRef<number>(DEFAULT_PHI);
  const theta = useRef<number>(DEFAULT_THETA);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const markersRef = useRef<Marker[]>([]);
  const oriented = useRef<boolean>(false);
  const lastView = useRef<{ phi: number; theta: number }>({ phi: NaN, theta: NaN });
  const reducedMotion = useRef<boolean>(false);
  const zoomRef = useRef<number>(MIN_ZOOM);
  const [zoom, setZoom] = useState<number>(MIN_ZOOM);
  const [available, setAvailable] = useState<boolean>(true);
  const { places, markers, activeSockets, unlocatedSockets } = useMemo<PlacesSummary>(
    () => collectPlaces(clientGroups, zoom),
    [clientGroups, zoom],
  );

  const applyRotation = useCallback((force = false): void => {
    const instance = globe.current;
    if (!instance) return;
    const last = lastView.current;
    if (!force && last.phi === phi.current && last.theta === theta.current) return;
    lastView.current = { phi: phi.current, theta: theta.current };
    instance.update({ phi: phi.current, theta: theta.current });
  }, []);

  const zoomTo = useCallback((value: number): void => {
    const next = lodash.clamp(value, MIN_ZOOM, MAX_ZOOM);
    zoomRef.current = next;
    setZoom(next);
    if (globe.current) globe.current.update({ scale: next, mapSamples: mapSamplesFor(next) });
  }, []);

  useEffect(() => {
    markersRef.current = markers;
    if (!oriented.current && places.length) {
      phi.current = phiForLongitude(places[0].location[1]);
      theta.current = thetaForLatitude(places[0].location[0]);
      oriented.current = true;
      lastView.current = { phi: NaN, theta: NaN };
      zoomTo(fitZoomFor(places));
      applyRotation();
    }
    if (globe.current) globe.current.update({ markers });
  }, [markers, places, applyRotation, zoomTo]);

  useEffect(() => {
    const element = wrapper.current;
    const surface = canvas.current;
    if (!element || !surface) return undefined;
    reducedMotion.current = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let size = 0;
    let frame = 0;

    function destroy(): void {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      if (globe.current) {
        globe.current.destroy();
        globe.current = null;
      }
      lastView.current = { phi: NaN, theta: NaN };
    }

    function animate(): void {
      if (!globe.current) return;
      // Keep a zoomed-in regional view steady; only the full-globe view spins on its own.
      if (!drag.current && zoomRef.current <= MIN_ZOOM + 0.01) phi.current += ROTATION_SPEED;
      applyRotation();
      frame = requestAnimationFrame(animate);
    }

    function create(width: number): void {
      try {
        const options: COBEOptions = {
          devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
          width,
          height: width,
          phi: phi.current,
          theta: theta.current,
          dark: 1,
          diffuse: 1.2,
          scale: zoomRef.current,
          mapSamples: mapSamplesFor(zoomRef.current),
          mapBrightness: 4,
          baseColor: [0.34, 0.41, 0.55],
          markerColor: [0.43, 0.66, 1],
          glowColor: [0.2, 0.24, 0.3],
          markers: markersRef.current,
        };
        globe.current = createGlobe(surface, options);
        lastView.current = { phi: phi.current, theta: theta.current };
        setAvailable(true);
        // cobe v2 does not run its documented onRender callback, so the rotation loop lives here.
        if (!reducedMotion.current) frame = requestAnimationFrame(animate);
      } catch {
        globe.current = null;
        setAvailable(false);
      }
    }

    function onWheel(event: WheelEvent): void {
      event.preventDefault();
      zoomTo(zoomRef.current * Math.exp(-event.deltaY * 0.0015));
    }

    const observer = new ResizeObserver((entries: ResizeObserverEntry[]): void => {
      const width = Math.floor(entries[0].contentRect.width);
      if (width <= 0) {
        size = 0;
        destroy();
        return;
      }
      if (width === size && globe.current) return;
      size = width;
      if (globe.current) globe.current.update({ width, height: width });
      else create(width);
    });
    observer.observe(element);
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      element.removeEventListener('wheel', onWheel);
      observer.disconnect();
      destroy();
    };
  }, [applyRotation, zoomTo]);

  function focusPlace(place: Place): void {
    phi.current = phiForLongitude(place.location[1]);
    theta.current = thetaForLatitude(place.location[0]);
    lastView.current = { phi: NaN, theta: NaN };
    applyRotation();
  }

  function fitUsers(): void {
    if (!places.length) return;
    focusPlace(places[0]);
    zoomTo(fitZoomFor(places));
  }

  function pointerDown(event: JSX.TargetedPointerEvent<HTMLDivElement>): void {
    drag.current = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function pointerMove(event: JSX.TargetedPointerEvent<HTMLDivElement>): void {
    if (!drag.current) return;
    const movementX = event.clientX - drag.current.x;
    const movementY = event.clientY - drag.current.y;
    drag.current = { x: event.clientX, y: event.clientY };
    phi.current += movementX * 0.006;
    theta.current = lodash.clamp(theta.current + movementY * 0.004, MIN_THETA, MAX_THETA);
    applyRotation();
  }

  function pointerUp(event: JSX.TargetedPointerEvent<HTMLDivElement>): void {
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  }

  const globeLabel = places.length
    ? `Interactive globe showing approximate locations of active users: ${lodash.join(
        lodash.map(places, (place: Place): string => `${place.label} (${place.active} open client sockets)`),
        ', ',
      )}.`
    : 'Interactive globe showing approximate locations of active users; no located users right now.';

  return (
    <section aria-labelledby="active-users-globe">
      <div class="card shadow-sm">
        <div class="card-body p-4">
          <div class="d-flex flex-wrap justify-content-between align-items-start gap-2 mb-3">
            <div>
              <h2 class="h4 mb-1" id="active-users-globe">
                Active users around the world
              </h2>
              <p class="text-body-secondary mb-0">
                Approximate locations from IP geolocation, not precise addresses. Markers are sized by open client
                sockets and the globe is updated live.
              </p>
            </div>
            <span class="badge text-bg-primary rounded-pill">
              {activeSockets} open {activeSockets === 1 ? 'socket' : 'sockets'}
            </span>
          </div>
          <div class="row g-4 align-items-center">
            <div class="col-lg-7">
              <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
                <span class="small text-body-secondary">
                  Drag to rotate, scroll to zoom, or pick a location to center it.
                </span>
                <div class="d-flex align-items-center gap-2">
                  <span class="small font-monospace text-body-secondary" aria-live="polite">
                    {zoom.toFixed(1)}×
                  </span>
                  <div class="btn-group btn-group-sm" role="group" aria-label="Globe zoom controls">
                    <button
                      type="button"
                      class="btn btn-outline-secondary"
                      aria-label="Zoom out"
                      disabled={zoom <= MIN_ZOOM}
                      onClick={() => zoomTo(zoomRef.current / ZOOM_STEP)}
                    >
                      −
                    </button>
                    <button
                      type="button"
                      class="btn btn-outline-secondary"
                      aria-label="Zoom in"
                      disabled={zoom >= MAX_ZOOM}
                      onClick={() => zoomTo(zoomRef.current * ZOOM_STEP)}
                    >
                      +
                    </button>
                  </div>
                  <button
                    type="button"
                    class="btn btn-sm btn-outline-primary"
                    disabled={!places.length}
                    onClick={fitUsers}
                  >
                    Fit users
                  </button>
                </div>
              </div>
              <div
                ref={wrapper}
                class="mx-auto"
                style={{
                  width: '100%',
                  maxWidth: '24rem',
                  aspectRatio: '1 / 1',
                  cursor: 'grab',
                  touchAction: 'pan-y',
                }}
                role="img"
                aria-label={globeLabel}
                onPointerDown={pointerDown}
                onPointerMove={pointerMove}
                onPointerUp={pointerUp}
                onPointerCancel={pointerUp}
              >
                <canvas ref={canvas} aria-hidden="true" class={available ? 'd-block w-100 h-100' : 'd-none'} />
              </div>
              {!available && (
                <div class="alert alert-secondary text-center mb-0" role="status">
                  The interactive globe is unavailable in this browser. Locations are listed alongside.
                </div>
              )}
            </div>
            <div class="col-lg-5">
              {places.length > 0 ? (
                <div class="list-group list-group-flush" role="group" aria-label="Active user locations">
                  {lodash.map(places, (place) => (
                    <button
                      type="button"
                      class="list-group-item list-group-item-action d-flex justify-content-between align-items-start gap-3 text-start"
                      key={place.key}
                      title={`Center the globe on ${place.label}`}
                      onClick={() => focusPlace(place)}
                    >
                      <span class="text-break">
                        <span class="d-block fw-semibold">{place.label}</span>
                        <span class="d-block small text-body-secondary">
                          {place.countryCode ? `${place.countryCode} · ` : ''}
                          {place.ips} {place.ips === 1 ? 'IP address' : 'IP addresses'}
                        </span>
                      </span>
                      <span class="badge text-bg-primary rounded-pill flex-shrink-0" title="Open client sockets">
                        {place.active}
                        <span class="visually-hidden"> open client sockets</span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <div class="text-center text-body-secondary py-4">
                  <p class="fw-semibold mb-1">
                    {activeSockets ? 'Locating active users...' : 'No active users right now'}
                  </p>
                  <p class="small mb-0">
                    {activeSockets
                      ? 'Locations appear once IP lookups finish.'
                      : 'Connect a subscription to see where its traffic comes from.'}
                  </p>
                </div>
              )}
              {unlocatedSockets > 0 && (
                <p class="small text-body-secondary mt-3 mb-0">
                  {unlocatedSockets} open {unlocatedSockets === 1 ? 'socket is' : 'sockets are'} not on the globe yet
                  (lookup pending or location unavailable).
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

GlobeMap.defaultProps = { clientGroups: [] };
