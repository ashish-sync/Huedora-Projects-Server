/**
 * Camp → WeatherAPI location (pure).
 *
 * Best source first: the camp's map pin (rounded to ~1 km so nearby camps share one
 * forecast), then city/district with state. A PIN alone is not used: WeatherAPI does not
 * resolve Indian PIN codes reliably.
 */

function clean(value) {
  return String(value ?? '').trim();
}

function slug(value) {
  return clean(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function parseCoords(lat, lng) {
  const latRaw = clean(lat);
  const lngRaw = clean(lng);
  if (!latRaw || !lngRaw) return null;
  const latitude = Number(latRaw);
  const longitude = Number(lngRaw);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  if (latitude === 0 && longitude === 0) return null;
  return { latitude, longitude };
}

/**
 * @returns {{ key: string, q: string, label: string, source: 'map' | 'city' } | null}
 */
export function resolveCampWeatherLocation(camp = {}) {
  const coords = parseCoords(camp.latitude, camp.longitude);
  const city = clean(camp.city) || clean(camp.district);
  const state = clean(camp.state) || clean(camp.stateName);
  const label = [city, state].filter(Boolean).join(', ');

  if (coords) {
    const lat = coords.latitude.toFixed(2);
    const lng = coords.longitude.toFixed(2);
    return { key: `geo_${lat}_${lng}`, q: `${lat},${lng}`, label: label || `${lat}, ${lng}`, source: 'map' };
  }
  if (city) {
    const q = [city, state, 'India'].filter(Boolean).join(', ');
    return { key: `place_${slug(city)}_${slug(state) || 'in'}`, q, label, source: 'city' };
  }
  return null;
}
