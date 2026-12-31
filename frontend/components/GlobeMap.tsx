import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import createGlobe from 'cobe';
import lodash from 'lodash';
import { IP_DETAILS_STATUS } from '@v2ray-manager/gateway/shared';

const ROTATION_SPEED = 0.004;
const MIN_THETA = -0.6;
const MAX_THETA = 0.6;

function locationLabel(details) {
  return lodash.join(lodash.compact([details.city, details.region, details.country]), ', ') || 'Unknown location';
}

function collectPlaces(clientGroups) {
  const places = new Map();
  let activeSockets = 0;
  let locatedSockets = 0;
  for (const group of clientGroups ?? []) {
    activeSockets += group.active;
    const details = group.ipDetails;
    if (
      details?.status === IP_DETAILS_STATUS.READY &&
      Number.isFinite(details.latitude) &&
      Number.isFinite(details.longitude)
    ) {
      locatedSockets += group.active;
      const key = `${details.latitude.toFixed(1)},${details.longitude.toFixed(1)}`;
      const place = places.get(key) ?? {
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
  const sorted = lodash.orderBy(Array.from(places.values()), ['active', 'label'], ['desc', 'asc']);
  return {
    places: sorted,
    markers: lodash.map(sorted, (place) => ({
      location: place.location,
      size: lodash.clamp(0.045 + Math.log10(place.active + 1) * 0.035, 0.045, 0.11),
    })),
    activeSockets,
    unlocatedSockets: Math.max(0, activeSockets - locatedSockets),
  };
}

export default function GlobeMap({ clientGroups = [] }) {
  const wrapper = useRef(null);
  const canvas = useRef(null);
  const globe = useRef(null);
  const phi = useRef(0.6);
  const theta = useRef(0.25);
  const drag = useRef(null);
  const markersRef = useRef([]);
  const reducedMotion = useRef(false);
  const [available, setAvailable] = useState(true);
  const { places, markers, activeSockets, unlocatedSockets } = useMemo(
    () => collectPlaces(clientGroups),
    [clientGroups],
  );

  useEffect(() => {
    markersRef.current = markers;
    if (globe.current) globe.current.update({ markers });
  }, [markers]);

  useEffect(() => {
    const element = wrapper.current;
    const surface = canvas.current;
    if (!element || !surface) return undefined;
    reducedMotion.current = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let size = 0;
    function destroy() {
      if (globe.current) {
        globe.current.destroy();
        globe.current = null;
      }
    }
    function create(width) {
      try {
        const options = {
          devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
          width,
          height: width,
          phi: phi.current,
          theta: theta.current,
          dark: 1,
          diffuse: 1.2,
          scale: 1,
          mapSamples: 16000,
          mapBrightness: 6,
          baseColor: [0.34, 0.41, 0.55],
          markerColor: [0.43, 0.66, 1],
          glowColor: [0.2, 0.24, 0.3],
          markers: markersRef.current,
          onRender(state) {
            if (!drag.current && !reducedMotion.current) phi.current += ROTATION_SPEED;
            state.phi = phi.current;
            state.theta = theta.current;
          },
        };
        // cobe accepts onRender at runtime, but its published types omit it.
        globe.current = createGlobe(surface, options as unknown as Parameters<typeof createGlobe>[1]);
        setAvailable(true);
      } catch {
        globe.current = null;
        setAvailable(false);
      }
    }
    const observer = new ResizeObserver((entries) => {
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
    return () => {
      observer.disconnect();
      destroy();
    };
  }, []);

  function pointerDown(event) {
    drag.current = { x: event.clientX, y: event.clientY };
    if (event.currentTarget.setPointerCapture) event.currentTarget.setPointerCapture(event.pointerId);
  }

  function pointerMove(event) {
    if (!drag.current) return;
    const movementX = event.clientX - drag.current.x;
    const movementY = event.clientY - drag.current.y;
    drag.current = { x: event.clientX, y: event.clientY };
    phi.current += movementX * 0.006;
    theta.current = lodash.clamp(theta.current + movementY * 0.004, MIN_THETA, MAX_THETA);
  }

  function pointerUp(event) {
    drag.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  }

  const globeLabel = places.length
    ? `Interactive globe showing approximate locations of active users: ${lodash.join(
        lodash.map(places, (place) => `${place.label} (${place.active} open client sockets)`),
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
                <ul class="list-group list-group-flush" aria-label="Active user locations">
                  {lodash.map(places, (place) => (
                    <li
                      class="list-group-item d-flex justify-content-between align-items-start gap-3 px-0"
                      key={place.key}
                    >
                      <div class="text-break">
                        <div class="fw-semibold">{place.label}</div>
                        <div class="small text-body-secondary">
                          {place.countryCode ? `${place.countryCode} · ` : ''}
                          {place.ips} {place.ips === 1 ? 'IP address' : 'IP addresses'}
                        </div>
                      </div>
                      <span class="badge text-bg-primary rounded-pill flex-shrink-0" title="Open client sockets">
                        {place.active}
                        <span class="visually-hidden"> open client sockets</span>
                      </span>
                    </li>
                  ))}
                </ul>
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
