import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { trimForecastResponse } from './weatherApi.client.js';
import { assessCampWeather, campWindowHours, RISK_LEVEL, RISK_TYPE } from './weatherRisk.js';
import { rawForecast } from './weatherTestFixtures.js';

const DATE = '2026-12-24';
const camp = { campDate: DATE, startTime: '10:00', endTime: '13:00' };

function forecastWith(hourOverrides, opts) {
  return trimForecastResponse(rawForecast([DATE], hourOverrides, opts));
}

describe('camp weather window', () => {
  it('covers the hour before the camp for travel, through the last camp hour', () => {
    assert.deepEqual(campWindowHours('10:00', '13:00'), { fromHour: 9, toHour: 12 });
    assert.deepEqual(campWindowHours('09:30', '12:15'), { fromHour: 8, toHour: 12 });
  });

  it('falls back to 9 am for three hours when times are missing or broken', () => {
    assert.deepEqual(campWindowHours('', ''), { fromHour: 8, toHour: 11 });
    assert.deepEqual(campWindowHours('25:00', 'later'), { fromHour: 8, toHour: 11 });
  });
});

describe('assessCampWeather', () => {
  it('is clear on a sunny day', () => {
    const result = assessCampWeather(camp, forecastWith());
    assert.equal(result.status, 'ok');
    assert.equal(result.level, RISK_LEVEL.CLEAR);
    assert.deepEqual(result.risks, []);
    assert.equal(result.summary.conditionText, 'Sunny');
    assert.match(result.summary.icon, /^https:\/\/cdn\.weatherapi\.com\//);
  });

  it('flags heavy rain during the camp as high risk', () => {
    const result = assessCampWeather(camp, forecastWith((_d, h) => (h === 11 ? { precip_mm: 9.2, chance_of_rain: 90 } : {})));
    assert.equal(result.level, RISK_LEVEL.HIGH);
    assert.equal(result.risks[0].type, RISK_TYPE.HEAVY_RAIN);
    assert.ok(result.risks[0].advice);
  });

  it('ignores rain after the camp has finished', () => {
    const result = assessCampWeather(camp, forecastWith((_d, h) => (h === 16 ? { precip_mm: 20, chance_of_rain: 95 } : {})));
    assert.equal(result.level, RISK_LEVEL.CLEAR);
  });

  it('grades a likely shower as moderate and a small chance as low', () => {
    const moderate = assessCampWeather(camp, forecastWith((_d, h) => (h === 10 ? { chance_of_rain: 70, precip_mm: 0.6 } : {})));
    assert.equal(moderate.level, RISK_LEVEL.MODERATE);
    const low = assessCampWeather(camp, forecastWith((_d, h) => (h === 10 ? { chance_of_rain: 35 } : {})));
    assert.equal(low.level, RISK_LEVEL.LOW);
  });

  it('flags thunderstorms as high risk', () => {
    const result = assessCampWeather(
      camp,
      forecastWith((_d, h) => (h === 12 ? { condition: { code: 1276, text: 'Moderate or heavy rain with thunder', icon: '' } } : {})),
    );
    assert.equal(result.level, RISK_LEVEL.HIGH);
    assert.equal(result.risks[0].type, RISK_TYPE.THUNDERSTORM);
  });

  it('grades heat by feels-like temperature', () => {
    const high = assessCampWeather(camp, forecastWith(() => ({ temp_c: 39, feelslike_c: 43, heatindex_c: 44 })));
    assert.equal(high.level, RISK_LEVEL.HIGH);
    assert.equal(high.risks[0].type, RISK_TYPE.HEAT);
    const moderate = assessCampWeather(camp, forecastWith(() => ({ temp_c: 36, feelslike_c: 38, heatindex_c: 38 })));
    assert.equal(moderate.level, RISK_LEVEL.MODERATE);
  });

  it('counts dense fog in the travel hour before the camp', () => {
    const result = assessCampWeather(
      camp,
      forecastWith((_d, h) => (h === 9 ? { vis_km: 0.1, condition: { code: 1135, text: 'Fog', icon: '' } } : {})),
    );
    assert.equal(result.level, RISK_LEVEL.HIGH);
    assert.equal(result.risks[0].type, RISK_TYPE.FOG);
  });

  it('flags strong wind and very poor air', () => {
    const wind = assessCampWeather(camp, forecastWith((_d, h) => (h === 11 ? { gust_kph: 48 } : {})));
    assert.equal(wind.level, RISK_LEVEL.MODERATE);
    assert.equal(wind.risks[0].type, RISK_TYPE.WIND);
    const air = assessCampWeather(camp, forecastWith(() => ({ air_quality: { 'us-epa-index': 5 } })));
    assert.equal(air.level, RISK_LEVEL.MODERATE);
    assert.equal(air.risks[0].type, RISK_TYPE.AIR);
  });

  it('raises official alerts that cover the camp date, using their instruction as advice', () => {
    const alert = {
      headline: 'Orange alert: heavy rainfall',
      severity: 'Severe',
      effective: '2026-12-23T00:00:00+05:30',
      expires: '2026-12-25T00:00:00+05:30',
      instruction: 'Avoid low-lying areas.',
    };
    const result = assessCampWeather(camp, forecastWith(undefined, { alerts: [alert] }));
    assert.equal(result.level, RISK_LEVEL.HIGH);
    assert.equal(result.risks[0].type, RISK_TYPE.OFFICIAL_ALERT);
    assert.equal(result.risks[0].advice, 'Avoid low-lying areas.');

    const later = { ...alert, effective: '2026-12-26T00:00:00+05:30', expires: '2026-12-27T00:00:00+05:30' };
    assert.equal(assessCampWeather(camp, forecastWith(undefined, { alerts: [later] })).level, RISK_LEVEL.CLEAR);
  });

  it('lists the worst risk first', () => {
    const result = assessCampWeather(
      camp,
      forecastWith((_d, h) => (h === 11 ? { chance_of_rain: 35, gust_kph: 70 } : {})),
    );
    assert.equal(result.risks[0].level, RISK_LEVEL.HIGH);
    assert.equal(result.risks.at(-1).level, RISK_LEVEL.LOW);
  });

  it('says when the camp date is beyond the forecast', () => {
    const result = assessCampWeather({ ...camp, campDate: '2026-12-30' }, forecastWith());
    assert.equal(result.status, 'beyond_horizon');
    assert.equal(result.level, null);
  });
});
