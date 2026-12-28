import dotenv from 'dotenv';

dotenv.config();

const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';
const mongoUriRaw = String(process.env.MONGODB_URI || '').trim().replace(/^['"]|['"]$/g, '');
const hasMongoUri = /^mongodb(\+srv)?:\/\//i.test(mongoUriRaw);

const useMongoose =
  isProd
    ? String(process.env.USE_MONGOOSE || 'false').toLowerCase() === 'true' || hasMongoUri
    : String(process.env.USE_MONGOOSE || 'false').toLowerCase() === 'true';

function strongSecret(name, value) {
  const v = String(value || '').trim();
  if (!isProd) {
    return v || `dev-only-${name.toLowerCase()}-not-for-production`;
  }
  if (!v || v.length < 32) {
    throw new Error(
      `[config] ${name} must be set to a strong secret (32+ characters) in production`
    );
  }
  const weakHints = ['change-me', 'dev-access', 'dev-refresh', 'tylo-one-dev-', 'password123'];
  if (weakHints.some((w) => v.toLowerCase().includes(w))) {
    throw new Error(`[config] ${name} looks like a placeholder. set a real secret in production`);
  }
  return v;
}

function resolveClientOrigin() {
  const fromEnv = String(process.env.CLIENT_ORIGIN || '').trim();
  if (fromEnv) return fromEnv;
  if (isProd) {
    throw new Error('[config] CLIENT_ORIGIN must be set in production');
  }
  return 'http://localhost:5173';
}

export const env = {
  port: Number(process.env.PORT || 5000),
  nodeEnv,
  isProd,
  clientOrigin: resolveClientOrigin(),
  useMemoryDb: String(process.env.USE_MEMORY_DB || 'false').toLowerCase() === 'true',
  useMongoose,
  /** Raw MONGODB_URI from environment (normalized at connect time). */
  mongoUriRaw,
  mongoUri: mongoUriRaw || 'mongodb://127.0.0.1:27017/tylo-one',
  jwtAccessSecret: strongSecret('JWT_ACCESS_SECRET', process.env.JWT_ACCESS_SECRET),
  jwtRefreshSecret: strongSecret('JWT_REFRESH_SECRET', process.env.JWT_REFRESH_SECRET),
  /**
   * Access JWT lifetime. Default 24h so one login lasts a work day even if the
   * httpOnly refresh cookie is not sent (Prod SPA and API are different origins).
   * Keep JWT_ACCESS_EXPIRES at 12h+ in hosted .env; 15m only works when refresh cookies succeed.
   */
  jwtAccessExpires: process.env.JWT_ACCESS_EXPIRES || '24h',
  jwtRefreshExpiresDays: (() => {
    const n = Number(process.env.JWT_REFRESH_EXPIRES_DAYS || 7);
    if (!Number.isFinite(n) || n < 1 || n > 90) {
      if (isProd) {
        throw new Error('[config] JWT_REFRESH_EXPIRES_DAYS must be a number between 1 and 90 in production');
      }
    }
    return Number.isFinite(n) && n >= 1 && n <= 90 ? n : 7;
  })(),
  /** Optional first-run admin. both must be set; never defaults to a public demo password */
  bootstrapAdminEmail: String(process.env.BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase(),
  bootstrapAdminPassword: String(process.env.BOOTSTRAP_ADMIN_PASSWORD || ''),
  bootstrapAdminName: String(process.env.BOOTSTRAP_ADMIN_NAME || 'Administrator').trim(),
  /**
   * When true (and bootstrap email/password are set), update that admin's password on boot.
   * Use once to recover a locked/forgotten production admin, then set back to false.
   */
  bootstrapAdminReset:
    String(process.env.BOOTSTRAP_ADMIN_RESET || 'false').toLowerCase() === 'true',
  /** Dev-only: create manager@ / verifier@ demo accounts. ignored in production */
  seedDemoUsers: !isProd && String(process.env.SEED_DEMO_USERS || 'false').toLowerCase() === 'true',
  uploadMaxBytes: Number(process.env.UPLOAD_MAX_BYTES || 10485760),
  /** Local JSON store directory (dev only). On Render use MongoDB instead. */
  dataDir: String(process.env.DATA_DIR || '').trim(),
  /** Uploaded files root. Mount a persistent disk here on Render if not using object storage. */
  uploadsDir: String(process.env.UPLOADS_DIR || '').trim(),
  /**
   * Cloudflare R2 object storage (S3 API). When credentials are set, uploads dual-write
   * to local disk + R2 and signed downloads fall back to R2 after redeploys.
   * See `server/src/storage/r2Env.js` for env var names (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, …).
   */
  r2Required: String(process.env.R2_REQUIRED || '').toLowerCase() === 'true',
  smtpEnabled: String(process.env.SMTP_ENABLED || 'false').toLowerCase() === 'true',
  seedAgreementSamples:
    !isProd && String(process.env.SEED_AGREEMENT_SAMPLES || 'false').toLowerCase() === 'true',
  /** Dev-only: seed Camp One demo client, camps, and operator account */
  seedCampOneDemo:
    !isProd && String(process.env.SEED_CAMP_ONE_DEMO || 'true').toLowerCase() === 'true',
  /** Dev-only: seed inbox samples for local demo accounts */
  seedDemoNotifications:
    !isProd && String(process.env.SEED_DEMO_NOTIFICATIONS || 'true').toLowerCase() === 'true',
  /** Public client key for Google Maps / Places (referrer-restricted in Google Cloud). */
  googleMapsApiKey: String(
    process.env.GOOGLE_MAPS_API_KEY || process.env.VITE_GOOGLE_MAPS_API_KEY || ''
  ).trim(),
  /** GIPHY key for Buzz Box GIF search. Sent to signed-in browsers (GIPHY forbids server proxying). */
  giphyApiKey: String(process.env.GIPHY_API_KEY || '').trim(),
  /** Server-only Ola Maps key for the public Camp Request Form autocomplete. */
  olaMapsApiKey: String(process.env.OLA_MAPS_API_KEY || '').trim(),
  /** OpenAI key for Manual Paste hybrid event extraction (server-only). */
  openaiApiKey: String(process.env.OPENAI_API_KEY || '').trim(),
  openaiModel: String(process.env.OPENAI_MODEL || 'gpt-4o-mini').trim() || 'gpt-4o-mini',
  openaiTimeoutMs: Math.max(5000, Number(process.env.OPENAI_TIMEOUT_MS || 25000) || 25000),
  /** Zen assistant: live AI answers need GEMINI_API_KEY or OPENAI_API_KEY; set ZEN_AI_ENABLED=false to force preview mode. */
  zenAiEnabled: String(process.env.ZEN_AI_ENABLED || 'true').toLowerCase() !== 'false',
  /** Optional model override for Zen (defaults to GEMINI_MODEL or OPENAI_MODEL for the active provider). */
  zenModel: String(process.env.ZEN_MODEL || '').trim(),
  /** Zen works out harder questions by planning several lookups; false keeps keyword matching only. */
  zenPlannerEnabled: String(process.env.ZEN_PLANNER_ENABLED || 'true').toLowerCase() !== 'false',
  /** Optional separate model for that planning step (defaults to Zen's own model). */
  zenPlannerModel: String(process.env.ZEN_PLANNER_MODEL || '').trim(),
  /** Zen provider: 'gemini', 'openai', or empty for automatic (Gemini when GEMINI_API_KEY is set). */
  zenProvider: String(process.env.ZEN_PROVIDER || '').trim().toLowerCase(),
  /** Optional idle timeout for Zen's AI stream (defaults to OPENAI_TIMEOUT_MS). */
  zenTimeoutMs: Number(process.env.ZEN_TIMEOUT_MS || 0) || 0,
  /** Google Gemini API key (server-only; never put it in a VITE_* variable). */
  geminiApiKey: String(process.env.GEMINI_API_KEY || '').trim(),
  geminiModel: String(process.env.GEMINI_MODEL || '').trim(),
  /** Zen voice dictation uses the browser's cloud speech service; set false to hide the mic. */
  zenVoiceInputEnabled:
    String(process.env.ZEN_VOICE_INPUT_ENABLED || 'true').toLowerCase() !== 'false',
  /** Zen Voice (text to speech): the engine in zen-tts/, reachable only from this server. */
  zenVoiceUrl: String(process.env.ZEN_VOICE_URL || 'http://127.0.0.1:5055').replace(/\/$/, ''),
  /** Optional: the engine's ZEN_TOKEN, if one is set there. */
  zenVoiceKey: String(process.env.ZEN_VOICE_KEY || '').trim(),
  /** WeatherAPI.com key (server-only). Without it, Sab Theek? says forecasts are not set up. */
  weatherApiKey: String(process.env.WEATHER_API_KEY || '').trim(),
  /** Days ahead to forecast (1–14). The free WeatherAPI plan gives 3; paid plans up to 14. */
  weatherForecastDays: Math.min(14, Math.max(1, Number(process.env.WEATHER_FORECAST_DAYS || 3) || 3)),
  /** Weather-risk alerts to coordinators. Off until switched on at the server. */
  weatherAlertsEnabled: String(process.env.WEATHER_ALERTS_ENABLED || 'false').toLowerCase() === 'true',
  /** WhatsApp camp details and reminders to the assigned HCW. Off until switched on at the server. */
  campWhatsAppEnabled: String(process.env.CAMP_WHATSAPP_ENABLED || 'false').toLowerCase() === 'true',
  /** The new Camp One messages: contact persons, HCWs and coordinator alerts. Off until switched on at the server. */
  campOneMessagesEnabled: String(process.env.CAMP_ONE_MESSAGES_ENABLED || 'false').toLowerCase() === 'true',
  /** Clients the Camp One messages are on for: names or ids separated by ";", or "all". Empty means nobody. */
  campOneMessagesClients: String(process.env.CAMP_ONE_MESSAGES_CLIENTS || '').trim(),
  /** Birthday card on WhatsApp to people who agreed to greetings. Off until switched on at the server. */
  birthdayWhatsAppEnabled: String(process.env.BIRTHDAY_WHATSAPP_ENABLED || 'false').toLowerCase() === 'true',
  /** Zen answers clients' field persons on WhatsApp about their own camps. Off until switched on. */
  zenWhatsAppAiEnabled: String(process.env.ZEN_WHATSAPP_AI_ENABLED || 'false').toLowerCase() === 'true',
  /** Most AI requests for WhatsApp messages in 24 hours, for everyone together. */
  zenWhatsAppAiDailyLimit: Math.max(0, Number(process.env.ZEN_WHATSAPP_AI_DAILY_LIMIT || 100) || 0),
  zenWhatsAppEnabled: String(process.env.ZEN_WHATSAPP_ENABLED || 'false').toLowerCase() === 'true',
  /** Safety cap on WeatherAPI calls per day (IST), across forecasts and sweeps. */
  weatherDailyCallLimit: Math.max(10, Number(process.env.WEATHER_DAILY_CALL_LIMIT || 2000) || 2000),
  /** When false, Manual Paste stays deterministic-only even if a key is present. */
  eventExtractorEnabled:
    String(process.env.EVENT_EXTRACTOR_ENABLED || 'true').toLowerCase() !== 'false',
};
