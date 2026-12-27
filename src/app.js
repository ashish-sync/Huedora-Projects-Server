import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { env } from './config/env.js';
import { corsOriginCallback } from './config/corsOrigins.js';
import { checkPersistenceReady as defaultCheckPersistenceReady } from './config/db.js';
import { correlationId, errorHandler, notFound } from './middleware/error.js';
import { responseSizeGuard } from './middleware/responseSizeGuard.js';
import { apiRateLimiter } from './middleware/apiRateLimit.js';

import authRoutes from './modules/auth/auth.routes.js';
import userRoutes from './modules/users/user.routes.js';
import hcwRoutes from './modules/hcws/hcw.routes.js';
import deviceRoutes from './modules/devices/device.routes.js';
import assetRoutes from './modules/assets/asset.routes.js';
import hqMasterRoutes from './modules/deviceSchedule/hq.routes.js';
import deviceScheduleRoutes from './modules/deviceSchedule/deviceSchedule.routes.js';
import deviceBookingRoutes from './modules/deviceBooking/deviceBooking.routes.js';
import clientHqRoutes from './modules/clientOne/clientHq.routes.js';
import agreementRoutes from './modules/agreements/agreement.routes.js';
import contactRoutes from './modules/contacts/contact.routes.js';
import qieRoutes from './modules/qie/qie.routes.js';
import templateRoutes from './modules/templates/template.routes.js';
import signatureRoutes from './modules/signatures/signature.routes.js';
import formRoutes from './modules/forms/form.routes.js';
import rerouterRoutes from './modules/rerouter/rerouter.routes.js';
import recipientRoutes from './modules/agreements/recipient.routes.js';
import verificationRoutes from './modules/verifications/verification.routes.js';
import selfVerifyRoutes from './modules/verifications/selfVerify.routes.js';
import movementRoutes from './modules/movements/movement.routes.js';
import { repairRoutes, maintenanceRoutes } from './modules/repairs/repair.routes.js';
import documentRoutes from './modules/documents/document.routes.js';
import notificationRoutes from './modules/notifications/notification.routes.js';
import entityWatchRoutes from './modules/notifications/entityWatch.routes.js';
import dashboardRoutes from './modules/dashboards/dashboard.routes.js';
import chatRoutes from './modules/chat/chat.routes.js';
import buzzRoutes from './modules/buzz/buzz.routes.js';
import calendarRoutes from './modules/calendar/calendar.routes.js';
import auditRoutes from './modules/audit/audit.routes.js';
import emailCenterRoutes from './modules/emailCenter/emailCenter.routes.js';
import clientMisRoutes from './modules/clientMis/clientMis.routes.js';
import breakHelperRoutes from './modules/breaks/breaksHelper.routes.js';
import breakRoutes from './modules/breaks/breaks.routes.js';
import supportRoutes from './modules/support/support.routes.js';
import supportAdminRoutes from './modules/support/support.admin.routes.js';
import proofRoutes from './modules/proof/proof.routes.js';
import importRoutes from './modules/imports/import.routes.js';
import campRoutes from './modules/camps/camp.routes.js';
import campOpsRoutes from './modules/campOps/campOps.routes.js';
import campOpsWhatsappRoutes from './modules/campOps/campOps.whatsapp.routes.js';
import assetRequestRoutes from './modules/assetRequests/assetRequest.routes.js';
import requestUploadRoutes from './modules/assetRequests/requestUpload.routes.js';
import campExecuteRoutes from './modules/campOps/campExecute.routes.js';
import campFeedbackRoutes from './modules/campOps/campFeedback.routes.js';
import { campConsentRoutes } from './modules/campOps/campConsent.routes.js';
import campRequestFormRoutes from './modules/campOps/campRequestForm.routes.js';
import clientOneRoutes from './modules/clientOne/clientOne.routes.js';
import logisticsRoutes from './modules/logistics/logistics.routes.js';
import financeRoutes from './modules/finance/finance.routes.js';
import geoRoutes from './modules/geo/geo.routes.js';
import picklistRoutes from './modules/picklists/picklist.routes.js';
import fileRoutes from './modules/files/file.routes.js';
import retentionRoutes from './modules/retention/retention.routes.js';
import objectStorageRoutes from './storage/objectStorage.routes.js';
import zenRoutes from './modules/zen/zen.routes.js';
import zenVoiceRoutes from './modules/zen/zen.voice.routes.js';
import weatherRoutes from './modules/weather/weather.routes.js';
import performanceRoutes from './modules/performance/performance.routes.js';
import { requestContextMiddleware } from './utils/requestContext.js';
import { installRecordChangeTracking } from './modules/audit/recordChanges.js';
import { startActivityArchiveSchedule } from './modules/audit/activityArchive.js';
import whatsappRoutes from './modules/whatsapp/whatsapp.routes.js';
import whatsappWebhookRoutes from './modules/whatsapp/whatsappWebhook.routes.js';

/** Meta signs the exact request bytes: keep them for the WhatsApp webhook paths only. */
const RAW_BODY_PATHS = ['/api/v1/whatsapp/webhook', '/api/v1/ingest/whatsapp/webhook'];
function captureWebhookRawBody(req, _res, buf) {
  const url = String(req.originalUrl || req.url || '');
  if (RAW_BODY_PATHS.some((p) => url === p || url.startsWith(`${p}?`) || url.startsWith(`${p}/`))) {
    req.rawBody = Buffer.from(buf);
  }
}

/**
 * True only for a caller on this machine that did not come through Nginx: a loopback
 * connection with no forwarding header. Does not depend on trust proxy (QA runs
 * without it, so there req.ip is 127.0.0.1 for every visitor).
 */
export function isLocalRequest(req) {
  const headers = req.headers || {};
  if (headers['x-forwarded-for'] || headers['x-real-ip'] || headers.forwarded) return false;
  const ip = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1';
}

export function createApp(options = {}) {
  const checkReady = options.checkReady || defaultCheckPersistenceReady;
  const app = express();

  // Render / Cloudflare sit behind a reverse proxy. needed for correct client IPs
  // (login rate limiting, audit logs). Without this, many users share one proxy IP.
  if (env.isProd) {
    app.set('trust proxy', 1);
  }

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  // Gzip/deflate for JSON/API payloads (Brotli when available via reverse proxy).
  app.use(
    compression({
      threshold: 1024,
    }),
  );
  app.use(
    cors({
      origin: corsOriginCallback,
      credentials: true,
    })
  );
  app.use(morgan(env.nodeEnv === 'production' ? 'combined' : 'dev'));
  app.use(express.json({ limit: '2mb', verify: captureWebhookRawBody }));
  // Larger JSON bodies only needed for camp paste/mapping — those routes accept
  // multipart file uploads for bulk data; keep default JSON small for heap safety.
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  app.use(correlationId);
  // Activity Log: who is acting, for every record change made while answering this request.
  installRecordChangeTracking();
  startActivityArchiveSchedule();
  app.use(requestContextMiddleware);
  app.use(responseSizeGuard({ warnBytes: 750_000 }));
  // General API limit (stricter limits stay on sign-in, public links, imports and AI).
  app.use(apiRateLimiter);
  // Request product images are only available through authenticated request routes.
  app.use('/uploads/asset-requests', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'File not found' } });
  });
  // Never expose a public static tree. Stored DB paths remain `/uploads/...`;
  // API responses convert them to short-lived signed `/api/v1/files/signed` URLs.
  // Direct `/uploads/*` access must not mint tokens (that would bypass auth).
  app.use('/uploads', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return res.status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } });
    }
    return res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Direct upload URLs are disabled. Use a signed file link from the API.',
      },
    });
  });

  /** Liveness: process is up. Do not check Mongo here (use /ready). */
  app.get('/api/v1/health', async (_req, res) => {
    const payload = {
      status: 'ok',
      live: true,
      service: 'tylo-one-api',
      ts: new Date().toISOString(),
    };
    if (String(process.env.MEMORY_LOG || '').toLowerCase() === 'true') {
      const m = process.memoryUsage();
      payload.memory = {
        rssMb: +(m.rss / 1024 / 1024).toFixed(1),
        heapUsedMb: +(m.heapUsed / 1024 / 1024).toFixed(1),
      };
      try {
        const { getCacheStats } = await import('./store/persistence.js');
        payload.cache = getCacheStats();
      } catch {
        payload.cache = { totalDocs: null };
      }
    }
    res.status(200).json({ data: payload });
  });

  /** Liveness probe alias for load balancers / frontend boot gate */
  app.get('/api/v1/live', (_req, res) => {
    res.status(200).json({
      data: {
        status: 'ok',
        live: true,
        service: 'tylo-one-api',
        ts: new Date().toISOString(),
      },
    });
  });

  /** Readiness: MongoDB connectivity (prod) or writable file store (dev). */
  app.get('/api/v1/ready', async (req, res) => {
    const check = await checkReady();
    // Storage and database details only for checks run on the server itself
    // (deploys, scripts); the public answer says ready or not, and why.
    const local = isLocalRequest(req);
    const objectStorage = local ? check.objectStorage || undefined : undefined;
    let indexes;
    try {
      const { getListIndexStatus } = await import('./store/persistence.js');
      indexes = getListIndexStatus();
    } catch {
      indexes = { ok: false, failed: [{ index: 'status_unavailable' }], ensuredAt: null };
    }
    const indexesBlocking =
      env.isProd
      && String(process.env.INDEX_ENSURE_STRICT || 'true').toLowerCase() !== 'false'
      && indexes
      && indexes.skipped !== true
      && indexes.ok === false;

    if (!check.ready || indexesBlocking) {
      return res.status(503).json({
        data: {
          status: 'not_ready',
          ready: false,
          reason: !check.ready
            ? check.reason
            : `Required Mongo list indexes unavailable: ${(indexes.failed || [])
              .map((f) => f.index)
              .join(', ')}`,
          persistence: check.persistence,
          objectStorage,
          indexes: local ? indexes : undefined,
          ts: new Date().toISOString(),
        },
      });
    }
    const degraded = indexes && indexes.skipped !== true && indexes.ok === false;
    res.status(200).json({
      data: {
        status: degraded ? 'degraded' : 'ok',
        ready: true,
        degraded: degraded || undefined,
        persistence: check.persistence,
        mongoHost: local ? check.mongoHost || undefined : undefined,
        objectStorage,
        indexes: local ? indexes : undefined,
        ts: new Date().toISOString(),
      },
    });
  });

  /** Public runtime config for the SPA (no secrets beyond referrer-restricted Maps keys). */
  app.get('/api/v1/config/public', (_req, res) => {
    res.json({
      data: {
        googleMapsApiKey: env.googleMapsApiKey || null,
      },
    });
  });

  // Public, token-gated custodian upload flow. Keep before the /api/v1 catch-all router.
  app.use('/api/v1/request-upload', requestUploadRoutes);
  app.use('/api/v1/camp-execute', campExecuteRoutes);
  app.use('/api/v1/camp-consent', campConsentRoutes);
  app.use('/api/v1/camp-feedback', campFeedbackRoutes);
  app.use('/api/v1/camp-request', campRequestFormRoutes);
  app.use('/api/v1/client-one', clientOneRoutes);
  app.use('/api/v1/support', supportRoutes);
  app.use('/api/v1/support', supportAdminRoutes);
  app.use('/api/v1/proof', proofRoutes);
  app.use('/api/v1/ingest/whatsapp', campOpsWhatsappRoutes);
  app.use('/api/v1/whatsapp/webhook', whatsappWebhookRoutes);
  app.use('/api/v1/whatsapp', whatsappRoutes);
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/users', userRoutes);
  app.use('/api/v1/hcws', hcwRoutes);
  app.use('/api/v1/devices', deviceRoutes);
  app.use('/api/v1/assets', assetRoutes);
  app.use('/api/v1/hq-masters', hqMasterRoutes);
  app.use('/api/v1/device-schedule', deviceScheduleRoutes);
  app.use('/api/v1/device-booking', deviceBookingRoutes);
  app.use('/api/v1/client-hqs', clientHqRoutes);
  app.use('/api/v1/agreements', agreementRoutes);
  app.use('/api/v1/recipient', recipientRoutes);
  app.use('/api/v1/contacts', contactRoutes);
  app.use('/api/v1/qie', qieRoutes);
  app.use('/api/v1/templates', templateRoutes);
  app.use('/api/v1/signatures', signatureRoutes);
  app.use('/api/v1/forms', formRoutes);
  app.use('/api/v1/rerouter', rerouterRoutes);
  app.use('/api/v1/verifications', verificationRoutes);
  app.use('/api/v1/self-verify', selfVerifyRoutes);
  app.use('/api/v1/movements', movementRoutes);
  app.use('/api/v1/documents', documentRoutes);
  app.use('/api/v1/notifications', notificationRoutes);
  app.use('/api/v1/entity-watches', entityWatchRoutes);
  app.use('/api/v1/dashboards', dashboardRoutes);
  app.use('/api/v1/chat', chatRoutes);
  app.use('/api/v1/buzz', buzzRoutes);
  app.use('/api/v1/calendar', calendarRoutes);
  app.use('/api/v1/audit-logs', auditRoutes);
  app.use('/api/v1/email-center', emailCenterRoutes);
  app.use('/api/v1/client-mis', clientMisRoutes);
  // Off unless BREAK_MONITORING_ENABLED=true.
  app.use('/api/v1/break-helper', breakHelperRoutes);
  app.use('/api/v1/breaks', breakRoutes);
  app.use('/api/v1/imports', importRoutes);
  app.use('/api/v1/camps', campRoutes);
  app.use('/api/v1/camp-ops', campOpsRoutes);
  app.use('/api/v1/asset-requests', assetRequestRoutes);
  app.use('/api/v1/logistics', logisticsRoutes);
  app.use('/api/v1/finance', financeRoutes);
  app.use('/api/v1/geo', geoRoutes);
  app.use('/api/v1/picklists', picklistRoutes);
  app.use('/api/v1/files', fileRoutes);
  app.use('/api/v1/system', objectStorageRoutes);
  app.use('/api/v1/retention', retentionRoutes);
  app.use('/api/v1/zen', zenRoutes);
  app.use('/api/v1/zen-voice', zenVoiceRoutes);
  app.use('/api/v1/weather', weatherRoutes);
  app.use('/api/v1/performance', performanceRoutes);
  // Scoped mounts only. never mount repairs as a /api/v1 catch-all (it hid missing routes).
  app.use('/api/v1/repairs', repairRoutes);
  app.use('/api/v1/maintenance', maintenanceRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
