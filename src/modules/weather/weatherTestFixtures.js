/** Test helpers: WeatherAPI-shaped responses (raw) for the weather tests. */

function hourRow(date, hour, over = {}) {
  const hh = String(hour).padStart(2, '0');
  return {
    time: `${date} ${hh}:00`,
    temp_c: 26,
    feelslike_c: 27,
    heatindex_c: 27,
    chance_of_rain: 0,
    precip_mm: 0,
    wind_kph: 8,
    gust_kph: 12,
    vis_km: 10,
    humidity: 50,
    uv: 4,
    air_quality: { 'us-epa-index': 2 },
    condition: { code: 1000, text: 'Sunny', icon: '//cdn.weatherapi.com/weather/64x64/day/113.png' },
    ...over,
  };
}

/**
 * @param {string[]} dates
 * @param {(date: string, hour: number) => object} [hourOverrides]
 * @param {{ alerts?: object[], dayOverrides?: (date: string) => object }} [opts]
 */
export function rawForecast(dates, hourOverrides = () => ({}), { alerts = [], dayOverrides = () => ({}) } = {}) {
  return {
    location: { name: 'Pune', region: 'Maharashtra', country: 'India', lat: 18.52, lon: 73.86, tz_id: 'Asia/Kolkata' },
    current: {
      temp_c: 24.3,
      feelslike_c: 25.1,
      humidity: 48,
      wind_kph: 9,
      is_day: 1,
      last_updated: `${dates[0]} 10:15`,
      air_quality: { 'us-epa-index': 3 },
      condition: { code: 1003, text: 'Partly cloudy', icon: '//cdn.weatherapi.com/weather/64x64/day/116.png' },
    },
    forecast: {
      forecastday: dates.map((date) => ({
        date,
        day: {
          maxtemp_c: 31,
          mintemp_c: 18,
          daily_chance_of_rain: 0,
          totalprecip_mm: 0,
          maxwind_kph: 12,
          avgvis_km: 10,
          uv: 6,
          air_quality: { 'us-epa-index': 2 },
          condition: { code: 1000, text: 'Sunny', icon: '//cdn.weatherapi.com/weather/64x64/day/113.png' },
          ...dayOverrides(date),
        },
        hour: Array.from({ length: 24 }, (_, h) => hourRow(date, h, hourOverrides(date, h))),
      })),
    },
    alerts: { alert: alerts },
  };
}

/** A fetch stand-in that records calls and answers with `body` (or a function of the URL). */
export function fakeFetch(body, { status = 200 } = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(String(url));
    const payload = typeof body === 'function' ? body(String(url)) : body;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    };
  };
  impl.calls = calls;
  return impl;
}
