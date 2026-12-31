import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TargetedPointerEvent } from 'preact';
import { geoGraticule10, geoOrthographic, geoPath } from 'd3-geo';
import { feature, mesh } from 'topojson-client';
import type { Topology } from 'topojson-specification';
import lodash from 'lodash';
import countriesTopology from 'world-atlas/countries-110m.json';
import { IP_DETAILS_STATUS } from '@v2ray-manager/gateway/shared';

const VIEW_SIZE = 400;
const HALF_VIEW = VIEW_SIZE / 2;
const BASE_SCALE = VIEW_SIZE * 0.42;
const ROTATION_DEGREES_PER_TICK = 0.25;
const ROTATION_TICK_MS = 33;
const MIN_LATITUDE = -80;
const MAX_LATITUDE = 80;
const MIN_ZOOM = 1;
const MAX_ZOOM = 6;
const ZOOM_STEP = 1.5;
const FIT_MARGIN = 1.25;
const FIT_COVERAGE = 0.9;
const MIN_FIT_CAP_RADIUS = 0.17;
const MAX_FIT_CAP_RADIUS = Math.PI / 2 - 0.1;
const DEFAULT_LONGITUDE = 10;
const DEFAULT_LATITUDE = 25;
const LABEL_ZOOM_THRESHOLD = 1.8;

const topology = countriesTopology as unknown as Topology;
const land = feature(topology, topology.objects.countries);
const borders = mesh(topology, topology.objects.countries, (a, b) => a !== b);
const graticule = geoGraticule10();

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
  shortLabel: string;
  countryCode: string | null | undefined;
  active: number;
  ips: number;
};

type PlacesSummary = {
  places: Place[];
  activeSockets: number;
  unlocatedSockets: number;
};

type ViewState = {
  longitude: number;
  latitude: number;
  zoom: number;
};

type ProjectedMarker = {
  place: Place;
  x: number;
  y: number;
};

type GlobeMapProps = {
  clientGroups?: ClientGroup[];
};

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

function shortLocationLabel(details: ClientGroupLocation): string {
  return details.city || details.region || details.country || 'Unknown';
}

function angularDistance(from: [number, number], to: [number, number]): number {
  const lat1 = (from[0] * Math.PI) / 180;
  const lat2 = (to[0] * Math.PI) / 180;
  const deltaLat = lat2 - lat1;
  const deltaLon = ((to[1] - from[1]) * Math.PI) / 180;
  const h = Math.sin(deltaLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Zooms to fit the locations covering most active sockets around the largest cluster. Small outliers stay off-screen
// so a dominant region (for example Iran) is shown in detail.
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

function normalizeLongitude(longitude: number): number {
  return ((((longitude + 180) % 360) + 360) % 360) - 180;
}

function initialView(places: Place[]): ViewState {
  const hub = places[0];
  if (!hub) return { longitude: DEFAULT_LONGITUDE, latitude: DEFAULT_LATITUDE, zoom: MIN_ZOOM };
  return {
    longitude: hub.location[1],
    latitude: lodash.clamp(hub.location[0], MIN_LATITUDE, MAX_LATITUDE),
    zoom: fitZoomFor(places),
  };
}

function markerRadius(active: number): number {
  return lodash.clamp(4 + Math.log10(active + 1) * 3.5, 4, 11);
}

// Place labels outward from the centre so nearby markers collide less often.
function markerLabelTransform(x: number, y: number): string {
  const dx = x - HALF_VIEW;
  const dy = y - HALF_VIEW;
  if (Math.hypot(dx, dy) < 24) return 'translate(-50%, calc(-100% - 11px))';
  const angle = Math.atan2(dy, dx);
  if (angle >= -Math.PI / 4 && angle < Math.PI / 4) return 'translate(11px, -50%)';
  if (angle >= Math.PI / 4 && angle < (3 * Math.PI) / 4) return 'translate(-50%, 11px)';
  if (angle >= (-3 * Math.PI) / 4 && angle < -Math.PI / 4) return 'translate(-50%, calc(-100% - 11px))';
  return 'translate(calc(-100% - 11px), -50%)';
}

function collectPlaces(clientGroups: ClientGroup[]): PlacesSummary {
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
        shortLabel: shortLocationLabel(details),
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
    activeSockets,
    unlocatedSockets: Math.max(0, activeSockets - locatedSockets),
  };
}

export default function GlobeMap({ clientGroups = [] }: GlobeMapProps) {
  const wrapper = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; longitude: number; latitude: number } | null>(null);
  const viewRef = useRef<ViewState>({ longitude: DEFAULT_LONGITUDE, latitude: DEFAULT_LATITUDE, zoom: MIN_ZOOM });
  const oriented = useRef<boolean>(false);
  const { places, activeSockets, unlocatedSockets } = useMemo<PlacesSummary>(
    () => collectPlaces(clientGroups),
    [clientGroups],
  );
  const [view, setView] = useState<ViewState>(() => initialView(places));

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    if (oriented.current || !places.length) return;
    oriented.current = true;
    setView(initialView(places));
  }, [places]);

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
    let frame = 0;
    let last = 0;
    function tick(now: number): void {
      frame = requestAnimationFrame(tick);
      if (now - last < ROTATION_TICK_MS) return;
      last = now;
      if (drag.current) return;
      // Keep a zoomed-in regional view steady; only the full-globe view spins on its own.
      setView((previous) =>
        previous.zoom <= MIN_ZOOM + 0.01
          ? { ...previous, longitude: normalizeLongitude(previous.longitude + ROTATION_DEGREES_PER_TICK) }
          : previous,
      );
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);

  const zoomTo = useCallback((value: number): void => {
    setView((previous) => ({ ...previous, zoom: lodash.clamp(value, MIN_ZOOM, MAX_ZOOM) }));
  }, []);

  useEffect(() => {
    const element = wrapper.current;
    if (!element) return undefined;
    function onWheel(event: WheelEvent): void {
      event.preventDefault();
      zoomTo(viewRef.current.zoom * Math.exp(-event.deltaY * 0.0015));
    }
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [zoomTo]);

  function focusPlace(place: Place): void {
    setView((previous) => ({
      ...previous,
      longitude: place.location[1],
      latitude: lodash.clamp(place.location[0], MIN_LATITUDE, MAX_LATITUDE),
    }));
  }

  function fitUsers(): void {
    if (places.length) setView(initialView(places));
  }

  function pointerDown(event: TargetedPointerEvent<HTMLDivElement>): void {
    drag.current = { x: event.clientX, y: event.clientY, longitude: view.longitude, latitude: view.latitude };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function pointerMove(event: TargetedPointerEvent<HTMLDivElement>): void {
    const active = drag.current;
    if (!active) return;
    const degreesPerPixel = 180 / Math.PI / (BASE_SCALE * viewRef.current.zoom);
    const longitude = normalizeLongitude(active.longitude - (event.clientX - active.x) * degreesPerPixel);
    const latitude = lodash.clamp(
      active.latitude + (event.clientY - active.y) * degreesPerPixel,
      MIN_LATITUDE,
      MAX_LATITUDE,
    );
    setView((previous) => ({ ...previous, longitude, latitude }));
  }

  function pointerUp(event: TargetedPointerEvent<HTMLDivElement>): void {
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  }

  const rendered = useMemo(() => {
    const projection = geoOrthographic()
      .scale(BASE_SCALE * view.zoom)
      .translate([HALF_VIEW, HALF_VIEW])
      .rotate([-view.longitude, -view.latitude])
      .clipAngle(90)
      .precision(0.3);
    const path = geoPath(projection);
    const markers: ProjectedMarker[] = [];
    for (const place of places) {
      const point = projection([place.location[1], place.location[0]]);
      if (point) markers.push({ place, x: point[0], y: point[1] });
    }
    return {
      sphere: path({ type: 'Sphere' }) ?? '',
      land: path(land) ?? '',
      borders: path(borders) ?? '',
      graticule: path(graticule) ?? '',
      markers,
    };
  }, [view, places]);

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
                    {view.zoom.toFixed(1)}×
                  </span>
                  <div class="btn-group btn-group-sm" role="group" aria-label="Globe zoom controls">
                    <button
                      type="button"
                      class="btn btn-outline-secondary"
                      aria-label="Zoom out"
                      disabled={view.zoom <= MIN_ZOOM}
                      onClick={() => zoomTo(view.zoom / ZOOM_STEP)}
                    >
                      −
                    </button>
                    <button
                      type="button"
                      class="btn btn-outline-secondary"
                      aria-label="Zoom in"
                      disabled={view.zoom >= MAX_ZOOM}
                      onClick={() => zoomTo(view.zoom * ZOOM_STEP)}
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
                class="position-relative mx-auto"
                style={{
                  width: '100%',
                  maxWidth: '24rem',
                  aspectRatio: '1 / 1',
                  cursor: 'grab',
                  touchAction: 'none',
                }}
                role="img"
                aria-label={globeLabel}
                onPointerDown={pointerDown}
                onPointerMove={pointerMove}
                onPointerUp={pointerUp}
                onPointerCancel={pointerUp}
              >
                <svg
                  viewBox={`0 0 ${VIEW_SIZE} ${VIEW_SIZE}`}
                  class="d-block w-100 h-100"
                  aria-hidden="true"
                  focusable="false"
                >
                  <defs>
                    <radialGradient id="globe-ocean" cx="35%" cy="30%" r="80%">
                      <stop offset="0%" stopColor="#22324a" />
                      <stop offset="100%" stopColor="#111a26" />
                    </radialGradient>
                    <clipPath id="globe-clip">
                      <path d={rendered.sphere} />
                    </clipPath>
                  </defs>
                  <path d={rendered.sphere} fill="url(#globe-ocean)" stroke="#3b4d69" strokeWidth="1.5" />
                  <g clipPath="url(#globe-clip)">
                    <path d={rendered.graticule} fill="none" stroke="#2b3a51" strokeWidth="0.6" />
                    <path d={rendered.land} fill="#41536d" stroke="#6b83a6" strokeWidth="0.5" />
                    <path d={rendered.borders} fill="none" stroke="#8ea4c2" strokeWidth="0.5" opacity="0.55" />
                    {rendered.markers.map(({ place, x, y }) => (
                      <g key={place.key} transform={`translate(${x} ${y})`}>
                        <title>
                          {place.label}: {place.active} open client {place.active === 1 ? 'socket' : 'sockets'}
                        </title>
                        <circle r={markerRadius(place.active)} fill="#6ea8fe" stroke="#0c1b2e" strokeWidth="1.5" />
                      </g>
                    ))}
                  </g>
                </svg>
                {view.zoom >= LABEL_ZOOM_THRESHOLD &&
                  rendered.markers.map(({ place, x, y }) => (
                    <span
                      key={place.key}
                      class="position-absolute badge rounded-pill bg-body-tertiary border text-body fw-normal text-nowrap pe-none"
                      style={{
                        left: `${(x / VIEW_SIZE) * 100}%`,
                        top: `${(y / VIEW_SIZE) * 100}%`,
                        transform: markerLabelTransform(x, y),
                      }}
                    >
                      {place.shortLabel} · <span class="font-monospace">{place.active}</span>
                    </span>
                  ))}
              </div>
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
