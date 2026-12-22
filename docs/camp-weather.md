# Camp weather (forecasts and weather-risk alerts)

Forecasts from [WeatherAPI.com](https://www.weatherapi.com) for camps, graded by risk.

## Where staff see it

**Sab Theek?**, the **Forecast** column in the camp list:

- the forecast during the camp slot (sky, temperature, chance of rain), with a badge when the risk is High or Moderate
- chance of rain above 45% and rainfall above 5 mm/hour are shown in red, here and in the full forecast
- clicking it opens the full forecast: what to plan for, with advice, and the hours that cover the slot (the hour before is included for travel)

Today shows by default; pick later dates to see the next days. Past days have no forecast.

Each person sees only the camps of the clients assigned to them, exactly as in Camp One.

## Settings (server `.env`)

| Setting | Default | Meaning |
|---|---|---|
| `WEATHER_API_KEY` | (none) | Required. Without it the column says "Not set up". |
| `WEATHER_FORECAST_DAYS` | `3` | Days ahead, 1–14. The free plan gives 3; paid plans up to 14. |
| `WEATHER_ALERTS_ENABLED` | `false` | In-app alerts when a camp in the next 3 days turns high-risk. |
| `WEATHER_DAILY_CALL_LIMIT` | `2000` | Safety cap on WeatherAPI calls per IST day. |

Restart the API after changing them (PM2 on the VPS). QA and Prod each need the key.

## How it works

- **Location**: the camp's map pin (rounded to about 1 km, so nearby camps share one forecast), otherwise city or district with state. Camps with neither show "No location".
- **Cache**: in memory, then the `weather_forecasts` collection, so restarts and deploys don't spend calls again. A forecast is kept 3 hours; a place WeatherAPI can't find for a day; an outage for 10 minutes. Several camps in one place make one call. Saved forecasts untouched for 2 days are removed.
- **Sweep**: every 3 hours (first run a minute after start). It refreshes forecasts for all upcoming camps. When alerts are on, it sends **one** in-app alert per high-risk camp, to the client's camp coordinators and their managers (Client Master assigned users), or to whoever raised the camp if none are set. Sent alerts are recorded in `camp_weather_alerts` so they are not repeated. Weather alerts are in-app only, not email.

## Risk rules (`src/modules/weather/weatherRisk.js`)

| Hazard | High | Moderate | Low |
|---|---|---|---|
| Official alert for the date | Severe or extreme | Other alerts | |
| Thunderstorm | Thunder with rain | Thunder possible | |
| Rain | ≥ 7.6 mm/h, or ≥ 64.5 mm in the day | ≥ 2.5 mm/h, or ≥ 60% chance | ≥ 30% chance |
| Heat (feels like) | ≥ 41 °C | ≥ 37 °C | |
| Cold | | ≤ 4 °C | ≤ 8 °C |
| Fog (includes travel hour) | Visibility < 200 m | < 1 km, or fog | |
| Wind gusts | ≥ 62 km/h | ≥ 40 km/h | |
| Air quality (US EPA index) | 6 Hazardous | 5 Very unhealthy | 4 Unhealthy |

## API (`/api/v1/weather`, signed in, Camp One read access)

- `GET /camps?dateFrom=&dateTo=`: forecasts for the camps in a date range, today onwards.
- `GET /camps/:id`: one camp with hourly detail.
- `GET /status`: whether it is set up, alert switch, last sweep, calls today.
- `POST /sweep`: run the sweep now (Admin and Super Admin).
