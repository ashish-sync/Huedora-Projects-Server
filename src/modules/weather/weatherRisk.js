/**
 * Camp weather-risk rules (pure, no I/O).
 *
 * Looks at the forecast hours that cover a camp's slot, plus the hour before it for
 * travel, and grades each hazard. Thresholds follow IMD practice for Indian plains:
 * heavy rain 7.6 mm/h or 64.5 mm/day, heatwave from ~41 °C feels-like, dense fog
 * below 200 m visibility, gale-force gusts from 62 km/h.
 */

export const RISK_LEVEL = Object.freeze({
  HIGH: 'high',
  MODERATE: 'moderate',
  LOW: 'low',
  CLEAR: 'clear',
});

const LEVEL_RANK = { clear: 0, low: 1, moderate: 2, high: 3 };

export function riskRank(level) {
  return LEVEL_RANK[level] ?? -1;
}

export function maxLevel(...levels) {
  return levels.reduce((best, lvl) => (riskRank(lvl) > riskRank(best) ? lvl : best), RISK_LEVEL.CLEAR);
}

/** WeatherAPI condition codes. */
const THUNDER_CODES = new Set([1273, 1276, 1279, 1282]);
const THUNDER_POSSIBLE_CODES = new Set([1087]);
const FOG_CODES = new Set([1135, 1147]);

export const RISK_TYPE = Object.freeze({
  OFFICIAL_ALERT: 'official_alert',
  THUNDERSTORM: 'thunderstorm',
  HEAVY_RAIN: 'heavy_rain',
  RAIN: 'rain',
  HEAT: 'heat',
  COLD: 'cold',
  FOG: 'fog',
  WIND: 'wind',
  AIR: 'air_quality',
});

const ADVICE = {
  [RISK_TYPE.THUNDERSTORM]: 'Check with the venue on the day, keep devices indoors, and consider moving the camp.',
  [RISK_TYPE.HEAVY_RAIN]: 'Confirm the venue is covered, carry rain covers for devices, and allow extra travel time.',
  [RISK_TYPE.RAIN]: 'Carry rain covers for devices and confirm the venue is covered.',
  [RISK_TYPE.HEAT]: 'Arrange drinking water and shade for patients and staff; an earlier slot helps.',
  [RISK_TYPE.COLD]: 'Keep the venue warm; elderly patients may arrive later than usual.',
  [RISK_TYPE.FOG]: 'Allow extra travel time; the HCW may reach late in the morning.',
  [RISK_TYPE.WIND]: 'Secure banners and canopies and avoid an open-air setup.',
  [RISK_TYPE.AIR]: 'Prefer an indoor setup and advise masks for patients with breathing problems.',
  [RISK_TYPE.OFFICIAL_ALERT]: 'Follow the official guidance and confirm the camp with the venue.',
};

const EPA_LABEL = { 4: 'Unhealthy', 5: 'Very unhealthy', 6: 'Hazardous' };

function parseClock(value, fallback) {
  const m = String(value || '').trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return fallback;
  return h * 60 + min;
}

/**
 * Hours of the day (0–23) that cover the camp, plus one hour before for travel.
 * @returns {{ fromHour: number, toHour: number }}
 */
export function campWindowHours(startTime, endTime) {
  const start = parseClock(startTime, 9 * 60);
  let end = parseClock(endTime, start + 180);
  if (end <= start) end = Math.min(start + 180, 23 * 60 + 59);
  const fromHour = Math.max(0, Math.floor(start / 60) - 1);
  const toHour = Math.min(23, Math.ceil(end / 60) - 1);
  return { fromHour, toHour: Math.max(fromHour, toHour) };
}

function maxOf(values) {
  const list = values.filter((v) => Number.isFinite(v));
  return list.length ? Math.max(...list) : null;
}

function minOf(values) {
  const list = values.filter((v) => Number.isFinite(v));
  return list.length ? Math.min(...list) : null;
}

function risk(type, level, label, detail) {
  return { type, level, label, detail, advice: ADVICE[type] || '' };
}

function alertCoversDate(alert, date) {
  const from = String(alert.effective || '').slice(0, 10);
  const to = String(alert.expires || '').slice(0, 10);
  if (!from && !to) return true;
  if (from && date < from) return false;
  if (to && date > to) return false;
  return true;
}

function alertLevel(alert) {
  const severity = String(alert.severity || '').toLowerCase();
  if (severity === 'extreme' || severity === 'severe') return RISK_LEVEL.HIGH;
  return RISK_LEVEL.MODERATE;
}

/**
 * Grade one camp against a trimmed forecast.
 * @param {{ campDate: string, startTime?: string, endTime?: string }} camp
 * @param {{ days: any[], alerts?: any[] }} forecast trimmed (see weatherApi.client.js)
 */
export function assessCampWeather(camp = {}, forecast = {}) {
  const date = String(camp.campDate || '').slice(0, 10);
  const day = (forecast.days || []).find((d) => d.date === date);
  if (!day) return { status: 'beyond_horizon', level: null, risks: [], summary: null, hours: [] };

  const { fromHour, toHour } = campWindowHours(camp.startTime, camp.endTime);
  let hours = (day.hours || []).filter((h) => h.hour >= fromHour && h.hour <= toHour);
  if (!hours.length) hours = day.hours || [];
  // Hours that are the camp itself (without the travel hour) drive rain/heat/wind.
  const campHours = hours.length > 1 ? hours.slice(1) : hours;

  const risks = [];

  // Official alerts for this date.
  for (const alert of forecast.alerts || []) {
    if (!alertCoversDate(alert, date)) continue;
    risks.push({
      ...risk(RISK_TYPE.OFFICIAL_ALERT, alertLevel(alert), 'Official weather alert', alert.headline),
      advice: alert.instruction || ADVICE[RISK_TYPE.OFFICIAL_ALERT],
    });
  }

  // Thunderstorms.
  const thunder = campHours.find((h) => THUNDER_CODES.has(h.condition?.code));
  const thunderPossible = campHours.find((h) => THUNDER_POSSIBLE_CODES.has(h.condition?.code));
  if (thunder) {
    risks.push(risk(RISK_TYPE.THUNDERSTORM, RISK_LEVEL.HIGH, 'Thunderstorm', `${thunder.condition.text} around ${thunder.time.slice(11, 16)}`));
  } else if (thunderPossible) {
    risks.push(risk(RISK_TYPE.THUNDERSTORM, RISK_LEVEL.MODERATE, 'Thunder possible', `Thundery outbreaks possible around ${thunderPossible.time.slice(11, 16)}`));
  }

  // Rain.
  const maxPrecip = maxOf(campHours.map((h) => h.precipMm)) ?? 0;
  const maxChance = maxOf(campHours.map((h) => h.chanceOfRain)) ?? 0;
  const dayPrecip = Number(day.totalPrecipMm) || 0;
  if (maxPrecip >= 7.6 || dayPrecip >= 64.5) {
    risks.push(risk(RISK_TYPE.HEAVY_RAIN, RISK_LEVEL.HIGH, 'Heavy rain', `Up to ${maxPrecip} mm/h during the camp, ${dayPrecip} mm in the day`));
  } else if (maxPrecip >= 2.5 || maxChance >= 60) {
    risks.push(risk(RISK_TYPE.RAIN, RISK_LEVEL.MODERATE, 'Rain likely', `${maxChance}% chance of rain, up to ${maxPrecip} mm/h`));
  } else if (maxChance >= 30) {
    risks.push(risk(RISK_TYPE.RAIN, RISK_LEVEL.LOW, 'Chance of rain', `${maxChance}% chance of rain`));
  }

  // Heat.
  const maxFeels = maxOf(campHours.map((h) => maxOf([h.heatIndexC, h.feelsLikeC, h.tempC])));
  if (maxFeels != null && maxFeels >= 41) {
    risks.push(risk(RISK_TYPE.HEAT, RISK_LEVEL.HIGH, 'Extreme heat', `Feels like ${maxFeels} °C`));
  } else if (maxFeels != null && maxFeels >= 37) {
    risks.push(risk(RISK_TYPE.HEAT, RISK_LEVEL.MODERATE, 'Hot', `Feels like ${maxFeels} °C`));
  }

  // Cold.
  const minTemp = minOf(hours.map((h) => h.tempC));
  if (minTemp != null && minTemp <= 4) {
    risks.push(risk(RISK_TYPE.COLD, RISK_LEVEL.MODERATE, 'Very cold', `Down to ${minTemp} °C`));
  } else if (minTemp != null && minTemp <= 8) {
    risks.push(risk(RISK_TYPE.COLD, RISK_LEVEL.LOW, 'Cold', `Down to ${minTemp} °C`));
  }

  // Fog and visibility (includes the travel hour).
  const minVis = minOf(hours.map((h) => h.visKm));
  const fogHour = hours.find((h) => FOG_CODES.has(h.condition?.code));
  if (minVis != null && minVis < 0.2) {
    risks.push(risk(RISK_TYPE.FOG, RISK_LEVEL.HIGH, 'Dense fog', `Visibility under 200 m`));
  } else if ((minVis != null && minVis < 1) || fogHour) {
    const detail = minVis != null && minVis < 1 ? `Visibility down to ${Math.round(minVis * 1000)} m` : 'Fog expected';
    risks.push(risk(RISK_TYPE.FOG, RISK_LEVEL.MODERATE, 'Fog', detail));
  }

  // Wind.
  const maxGust = maxOf(campHours.map((h) => maxOf([h.gustKph, h.windKph])));
  if (maxGust != null && maxGust >= 62) {
    risks.push(risk(RISK_TYPE.WIND, RISK_LEVEL.HIGH, 'Gale-force wind', `Gusts up to ${maxGust} km/h`));
  } else if (maxGust != null && maxGust >= 40) {
    risks.push(risk(RISK_TYPE.WIND, RISK_LEVEL.MODERATE, 'Strong wind', `Gusts up to ${maxGust} km/h`));
  }

  // Air quality (US EPA index 1–6).
  const maxAqi = maxOf(campHours.map((h) => h.aqi)) ?? day.aqi;
  if (maxAqi != null && maxAqi >= 6) {
    risks.push(risk(RISK_TYPE.AIR, RISK_LEVEL.HIGH, 'Hazardous air', EPA_LABEL[6]));
  } else if (maxAqi != null && maxAqi >= 5) {
    risks.push(risk(RISK_TYPE.AIR, RISK_LEVEL.MODERATE, 'Very poor air', EPA_LABEL[5]));
  } else if (maxAqi != null && maxAqi >= 4) {
    risks.push(risk(RISK_TYPE.AIR, RISK_LEVEL.LOW, 'Poor air', EPA_LABEL[4]));
  }

  risks.sort((a, b) => riskRank(b.level) - riskRank(a.level));
  const level = risks.length ? maxLevel(...risks.map((r) => r.level)) : RISK_LEVEL.CLEAR;

  const mid = campHours[Math.floor(campHours.length / 2)] || null;
  const summary = {
    conditionText: mid?.condition?.text || day.condition?.text || '',
    icon: mid?.condition?.icon || day.condition?.icon || '',
    minTempC: minOf(campHours.map((h) => h.tempC)) ?? day.minTempC,
    maxTempC: maxOf(campHours.map((h) => h.tempC)) ?? day.maxTempC,
    chanceOfRain: maxChance,
    precipMm: maxPrecip,
    gustKph: maxGust,
    aqi: maxAqi ?? null,
  };

  return { status: 'ok', level, risks, summary, hours };
}
