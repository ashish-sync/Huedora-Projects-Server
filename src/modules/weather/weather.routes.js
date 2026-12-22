import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/helpers.js';
import { env } from '../../config/env.js';
import { requireCampAdmin, requireCampRead } from '../campOps/campOps.auth.js';
import { isWeatherConfigured } from './weatherApi.client.js';
import { weatherCallStats } from './weatherCache.js';
import { buildCampWeather, buildWeatherWatch } from './campWeather.service.js';
import { runWeatherSweep, weatherSweepState } from './weatherAlerts.js';
import { buildLocalWeather } from './localWeather.service.js';

const router = Router();
router.use(authenticate);

/** Is Weather Watch set up, and how is it doing. */
router.get(
  '/status',
  requireCampRead,
  asyncHandler(async (_req, res) => {
    res.json({
      data: {
        configured: isWeatherConfigured(),
        forecastDays: env.weatherForecastDays,
        alertsEnabled: env.weatherAlertsEnabled,
        ...weatherSweepState(),
        calls: weatherCallStats(),
      },
    });
  }),
);

/** Weather where the signed-in person is (home page header). Any signed-in user. */
router.get(
  '/local',
  asyncHandler(async (req, res) => {
    const data = await buildLocalWeather({ lat: req.query.lat, lng: req.query.lng });
    res.set('Cache-Control', 'private, max-age=300');
    res.json({ data });
  }),
);

/** Upcoming camps with forecast and weather risk (scoped like Camp One). */
router.get(
  '/camps',
  requireCampRead,
  asyncHandler(async (req, res) => {
    const data = await buildWeatherWatch(req.user, {
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
      risk: req.query.risk,
      q: req.query.q,
    });
    res.set('Cache-Control', 'private, max-age=60');
    res.json({ data });
  }),
);

/** One camp's forecast with hourly detail for its slot. */
router.get(
  '/camps/:id',
  requireCampRead,
  asyncHandler(async (req, res) => {
    const data = await buildCampWeather(req.user, req.params.id);
    res.set('Cache-Control', 'private, max-age=60');
    res.json({ data });
  }),
);

/** Run the sweep now (Admin / Super Admin). Sends alerts only if they are switched on. */
router.post(
  '/sweep',
  requireCampAdmin,
  asyncHandler(async (_req, res) => {
    const data = await runWeatherSweep();
    res.json({ data });
  }),
);

export default router;
