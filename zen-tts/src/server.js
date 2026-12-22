// Zen TTS web server. No framework: node:http only.
//
// One speech job runs at a time. Others wait in a short queue (ZEN_MAX_QUEUE);
// beyond that the server answers "busy". Each visitor may have only one job
// queued or running. Finished audio is cached on disk, and cache hits skip the queue.
import http from "node:http";
import crypto from "node:crypto";
import { readFile, writeFile, mkdir, readdir, stat, unlink, rename } from "node:fs/promises";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { ROOT, VOICES, SPEED, SAMPLE_RATE, clampSpeed } from "./config.js";
import { cleanText } from "./clean.js";
import { encodeWav, concat } from "./wav.js";

const env = process.env;
const CFG = {
  port: Number(env.PORT) || 5055,
  host: env.HOST || "127.0.0.1",
  token: env.ZEN_TOKEN || "",
  maxChars: Number(env.ZEN_MAX_CHARS) || 3000,
  maxQueue: env.ZEN_MAX_QUEUE !== undefined ? Number(env.ZEN_MAX_QUEUE) : 3,
  ratePerMin: Number(env.ZEN_RATE_PER_MIN) || 12,
  cacheMb: env.ZEN_CACHE_MB !== undefined ? Number(env.ZEN_CACHE_MB) : 200,
  idleMin: env.ZEN_IDLE_MINUTES !== undefined ? Number(env.ZEN_IDLE_MINUTES) : 30,
  trustProxy: env.ZEN_TRUST_PROXY !== "0",
};
const PUBLIC = path.join(ROOT, "public");
const CACHE = path.join(ROOT, "data", "cache");

// ---------- single-job queue ----------

const waiting = []; // jobs not started yet
let running = null;

class BusyError extends Error {}

/** Queue a job. job.run() does the work; job.cancelled is set if the client leaves. */
function enqueue(job) {
  if (running?.ip === job.ip || waiting.some((j) => j.ip === job.ip)) {
    throw new BusyError("You already have audio being made. Please wait for it to finish.");
  }
  if ((running ? 1 : 0) + waiting.length >= 1 + CFG.maxQueue) {
    throw new BusyError("Zen is busy making someone else's audio. Please try again in a moment.");
  }
  job.done = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
  waiting.push(job);
  setImmediate(pump); // after the caller has sent its response headers
  return job;
}

function position(job) {
  return waiting.indexOf(job) + 1; // 0 = running
}

async function pump() {
  if (running) return;
  const job = waiting.shift();
  if (!job) return;
  running = job;
  job.onPosition?.(0);
  for (const j of waiting) j.onPosition?.(position(j));
  try {
    if (job.cancelled) throw Object.assign(new Error("cancelled"), { code: "CANCELLED" });
    job.resolve(await job.run());
  } catch (e) {
    job.reject(e);
  } finally {
    running = null;
    setImmediate(pump);
    scheduleIdleUnload();
  }
}

function cancel(job) {
  job.cancelled = true;
  const i = waiting.indexOf(job);
  if (i >= 0) {
    waiting.splice(i, 1);
    job.reject(Object.assign(new Error("cancelled"), { code: "CANCELLED" }));
    for (const j of waiting) j.onPosition?.(position(j));
  }
}

// ---------- rate limit ----------

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  list.push(now);
  hits.set(ip, list);
  return list.length > CFG.ratePerMin;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) if (!list.some((t) => now - t < 60_000)) hits.delete(ip);
}, 60_000).unref();

// ---------- cache ----------
// Finished audio on disk, capped by total size (ZEN_CACHE_MB). The index lives in
// memory, so a miss costs no disk access and pruning never rescans the folder.

const cacheIndex = new Map(); // key -> { size, used }
let cacheBytes = 0;

async function cacheInit() {
  await mkdir(CACHE, { recursive: true });
  for (const f of await readdir(CACHE)) {
    if (!f.endsWith(".wav")) { await unlink(path.join(CACHE, f)).catch(() => {}); continue; }
    const st = await stat(path.join(CACHE, f));
    cacheIndex.set(f.slice(0, -4), { size: st.size, used: st.mtimeMs });
    cacheBytes += st.size;
  }
  await cachePrune();
}

function cacheKey({ text, voice, speed, accent }) {
  return crypto.createHash("sha1").update(JSON.stringify([cleanText(text), voice, speed, accent])).digest("hex");
}

async function cacheGet(key) {
  const entry = cacheIndex.get(key);
  if (!entry) return null;
  try {
    const buf = await readFile(path.join(CACHE, `${key}.wav`));
    entry.used = Date.now();
    return buf;
  } catch {
    cacheIndex.delete(key);
    cacheBytes -= entry.size;
    return null;
  }
}

async function cachePut(key, wav) {
  const max = CFG.cacheMb * 1048576;
  if (!max || wav.length > max / 4 || cacheIndex.has(key)) return;
  const tmp = path.join(CACHE, `${key}.tmp`);
  await writeFile(tmp, wav);
  await rename(tmp, path.join(CACHE, `${key}.wav`));
  cacheIndex.set(key, { size: wav.length, used: Date.now() });
  cacheBytes += wav.length;
  await cachePrune();
}

async function cachePrune() {
  const max = CFG.cacheMb * 1048576;
  if (cacheBytes <= max) return;
  const oldest = [...cacheIndex].sort((a, b) => a[1].used - b[1].used);
  for (const [key, { size }] of oldest) {
    if (cacheBytes <= max * 0.9) break; // trim to 90% so it doesn't prune on every write
    cacheIndex.delete(key);
    cacheBytes -= size;
    await unlink(path.join(CACHE, `${key}.wav`)).catch(() => {});
  }
}

// ---------- helpers ----------

function clientIp(req) {
  if (CFG.trustProxy) {
    const fwd = req.headers["x-forwarded-for"];
    if (fwd) return String(fwd).split(",")[0].trim();
    if (req.headers["x-real-ip"]) return String(req.headers["x-real-ip"]);
  }
  return req.socket.remoteAddress || "?";
}

function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
  res.end(JSON.stringify(body));
}

async function readBody(req, limit = 64 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("Text is too long."), { status: 413 });
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw Object.assign(new Error("Request body must be JSON."), { status: 400 });
  }
}

function authorised(req) {
  if (!CFG.token) return true;
  const h = req.headers.authorization || "";
  const given = h.startsWith("Bearer ") ? h.slice(7) : String(req.headers["x-zen-key"] || "");
  const a = Buffer.from(given);
  const b = Buffer.from(CFG.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Validates a speech request; returns normalised fields or throws {status}. */
function parseSpeech(body) {
  const text = String(body.text ?? body.input ?? "").trim();
  if (!text) throw Object.assign(new Error("Please type some text."), { status: 400 });
  if (text.length > CFG.maxChars) throw Object.assign(new Error(`Text is too long (max ${CFG.maxChars} characters).`), { status: 413 });
  const voice = String(body.voice || VOICES[0].id).toLowerCase();
  if (!VOICES.some((v) => v.id === voice)) throw Object.assign(new Error(`Unknown voice "${voice}".`), { status: 400 });
  const accent = body.accent === "us" ? "us" : "in";
  return { text, voice, speed: clampSpeed(body.speed ?? SPEED.default), accent };
}

function log(fields) {
  // Never logs the text itself.
  console.log(new Date().toISOString(), Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(" "));
}

function pcm16(samples) {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), i * 2);
  }
  return out;
}

// ---------- model worker ----------
// The model lives in one child process (src/worker.js). It loads at start, exits after
// ZEN_IDLE_MINUTES with no requests (the OS gets all its RAM back), and starts again
// on the next request.

let worker = null;
let workerReady = null; // Promise while loading or loaded
let loaded = false;
let unloading = false;
let VARIANT = "";
let current = null; // { id, onPiece, resolve, reject }
let nextId = 1;
let idleTimer = null;
let engineRss = 0; // engine process memory, reported by it after each job

function loadWorker() {
  if (workerReady) return workerReady;
  const t0 = performance.now();
  const w = fork(fileURLToPath(new URL("./worker.js", import.meta.url)), [], {
    serialization: "advanced", // audio arrives as Float32Array without JSON overhead
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  worker = w;
  workerReady = new Promise((resolve, reject) => {
    w.on("message", (m) => {
      if (m.rss) engineRss = m.rss;
      if (m.type === "ready") {
        loaded = true;
        VARIANT = m.variant;
        log({ model: "loaded", variant: m.variant, load_ms: (performance.now() - t0).toFixed(0) });
        return resolve();
      }
      if (!current || m.id !== current.id) return;
      if (m.type === "piece") current.onPiece(m.pcm);
      else if (m.type === "done") { current.resolve(); current = null; }
      else if (m.type === "error") { current.reject(Object.assign(new Error(m.message), { code: m.code })); current = null; }
    });
    w.on("error", (e) => { log({ worker: "error", msg: e.message }); reject(e); });
    w.on("exit", (code) => {
      if (!unloading) log({ worker: "exit", code });
      unloading = false;
      worker = null;
      workerReady = null;
      loaded = false;
      engineRss = 0;
      if (current) { current.reject(new Error("The speech engine stopped.")); current = null; }
      reject(new Error("The speech engine stopped."));
    });
  });
  workerReady.catch(() => {});
  return workerReady;
}

function scheduleIdleUnload() {
  clearTimeout(idleTimer);
  if (!CFG.idleMin) return;
  idleTimer = setTimeout(() => {
    if (running || waiting.length || !worker) return;
    unloading = true;
    worker.kill();
    log({ model: "unloaded", idle_min: CFG.idleMin });
  }, CFG.idleMin * 60_000);
  idleTimer.unref();
}

/** Runs one job in the worker, calling onPiece with each Float32Array of audio. */
async function inWorker(sp, onPiece, isCancelled, onWaking) {
  if (!loaded) onWaking?.();
  await loadWorker();
  return new Promise((resolve, reject) => {
    const id = nextId++;
    // Watch for the visitor leaving; the engine checks between chunks.
    const watch = setInterval(() => {
      if (isCancelled()) { clearInterval(watch); worker?.send({ type: "cancel", id }); }
    }, 200);
    current = {
      id,
      onPiece,
      resolve: (v) => { clearInterval(watch); resolve(v); },
      reject: (e) => { clearInterval(watch); reject(e); },
    };
    worker.send({ type: "job", id, ...sp });
  });
}

// ---------- speech endpoints ----------

/** Runs a speech job through the queue, calling onPiece for each audio piece. Returns the full WAV. */
function runSpeech(ip, sp, { onPiece, onPosition, onWaking, isGone }) {
  const job = {
    ip,
    onPosition,
    run: async () => {
      const t0 = performance.now();
      const parts = [];
      await inWorker(sp, (piece) => { parts.push(piece); onPiece?.(piece); }, () => job.cancelled || isGone(), onWaking);
      const pcm = concat(parts);
      const wav = encodeWav(pcm, SAMPLE_RATE);
      const secs = pcm.length / SAMPLE_RATE;
      log({ job: "done", chars: sp.text.length, voice: sp.voice, speed: sp.speed, audio_s: secs.toFixed(1), took_ms: (performance.now() - t0).toFixed(0) });
      return wav;
    },
  };
  enqueue(job);
  return job;
}

// Plain WAV in one response. Used by /api/tts and the OpenAI-style /v1/audio/speech.
async function handleWav(req, res, body) {
  const sp = parseSpeech(body);
  const ip = clientIp(req);
  const key = cacheKey(sp);
  const cached = await cacheGet(key);
  if (cached) {
    res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": cached.length, "X-Zen-Cache": "hit", "Cache-Control": "no-store" });
    return res.end(cached);
  }
  if (rateLimited(ip)) return sendJson(res, 429, { error: "Too many requests. Please wait a minute." });
  let gone = false;
  const job = runSpeech(ip, sp, { isGone: () => gone });
  res.on("close", () => { if (!res.writableEnded) { gone = true; cancel(job); } });
  const wav = await job.done;
  cachePut(key, wav).catch((e) => log({ cache: "error", msg: e.message }));
  if (gone) return;
  res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": wav.length, "X-Zen-Cache": "miss", "Cache-Control": "no-store" });
  res.end(wav);
}

// Streamed for the web page, so playback starts after the first sentence.
// Frames: 1 byte type + 4 byte little-endian length + payload.
//   Q = queue position (JSON)  A = 16-bit PCM audio at 24 kHz  D = done (JSON)  E = error (text)
function frame(type, payload) {
  const head = Buffer.alloc(5);
  head.write(type, 0, "ascii");
  head.writeUInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

async function handleStream(req, res, body) {
  const sp = parseSpeech(body);
  const ip = clientIp(req);
  const key = cacheKey(sp);
  const head = { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no", "X-Sample-Rate": String(SAMPLE_RATE) };
  const cached = await cacheGet(key);
  if (cached) {
    res.writeHead(200, { ...head, "X-Zen-Cache": "hit" });
    res.write(frame("A", cached.subarray(44)));
    return res.end(frame("D", Buffer.from(JSON.stringify({ cached: true }))));
  }
  if (rateLimited(ip)) return sendJson(res, 429, { error: "Too many requests. Please wait a minute." });

  let gone = false;
  let job;
  try {
    job = runSpeech(ip, sp, {
      isGone: () => gone,
      onPiece: (p) => !gone && res.write(frame("A", pcm16(p))),
      onPosition: (n) => !gone && res.write(frame("Q", Buffer.from(JSON.stringify({ position: n })))),
      onWaking: () => !gone && res.write(frame("Q", Buffer.from(JSON.stringify({ position: 0, waking: true })))),
    });
  } catch (e) {
    if (e instanceof BusyError) return sendJson(res, 503, { error: e.message }, { "Retry-After": "5" });
    throw e;
  }
  res.writeHead(200, { ...head, "X-Zen-Cache": "miss" });
  res.on("close", () => { if (!res.writableEnded) { gone = true; cancel(job); } });
  res.write(frame("Q", Buffer.from(JSON.stringify({ position: position(job) }))));
  try {
    const wav = await job.done;
    cachePut(key, wav).catch((e) => log({ cache: "error", msg: e.message }));
    if (!gone) res.end(frame("D", Buffer.from(JSON.stringify({ cached: false }))));
  } catch (e) {
    if (e.code === "CANCELLED") return log({ job: "cancelled", chars: sp.text.length });
    log({ job: "error", msg: e.message });
    if (!gone) res.end(frame("E", Buffer.from("Something went wrong while making the audio.")));
  }
}

// ---------- static files ----------

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".png": "image/png" };
const SECURITY = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'self'; media-src 'self' blob:; img-src 'self' data:; frame-ancestors 'self'",
};

// Page files are tiny but compress ~70%; compressed copies are kept in memory per version.
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg"]);
const packed = new Map(); // "etag|enc" -> Buffer

function compressed(data, etag, accept) {
  const enc = /\bbr\b/.test(accept) ? "br" : /\bgzip\b/.test(accept) ? "gzip" : null;
  if (!enc) return null;
  const k = `${etag}|${enc}`;
  if (!packed.has(k)) {
    if (packed.size > 50) packed.clear();
    packed.set(k, enc === "br"
      ? zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } })
      : zlib.gzipSync(data, { level: 9 }));
  }
  return { enc, body: packed.get(k) };
}

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, "");
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) return sendJson(res, 404, { error: "Not found" });
  try {
    const info = await stat(file);
    // Revalidate every time (cheap 304s), so a deploy shows up immediately.
    const etag = `"${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}"`;
    const head = { "Cache-Control": "no-cache", ETag: etag, Vary: "Accept-Encoding", ...SECURITY };
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, head); return res.end(); }
    const ext = path.extname(file);
    let data = await readFile(file);
    const type = { "Content-Type": TYPES[ext] || "application/octet-stream" };
    const z = COMPRESSIBLE.has(ext) ? compressed(data, etag, String(req.headers["accept-encoding"] || "")) : null;
    if (z) { data = z.body; type["Content-Encoding"] = z.enc; }
    res.writeHead(200, { ...type, "Content-Length": data.length, ...head });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch {
    sendJson(res, 404, { error: "Not found" });
  }
}

// ---------- router ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname.replace(/\/+$/, "") || "/";
  try {
    if (req.method === "GET" && p === "/api/health") {
      return sendJson(res, 200, {
        ok: true, model: VARIANT, loaded, busy: !!running, queued: waiting.length,
        ram_mb: { server: Math.round(process.memoryUsage().rss / 1048576), engine: Math.round(engineRss / 1048576) },
        cache_mb: Math.round(cacheBytes / 1048576),
      });
    }
    if (req.method === "GET" && p === "/api/voices") {
      return sendJson(res, 200, {
        voices: VOICES.map(({ id, name, gender }) => ({ id, name, gender })),
        speed: SPEED,
        maxChars: CFG.maxChars,
        needsKey: !!CFG.token,
      });
    }
    const speech = { "/api/tts": handleWav, "/v1/audio/speech": handleWav, "/api/tts/stream": handleStream }[p];
    if (speech) {
      if (req.method !== "POST") return sendJson(res, 405, { error: "Use POST." });
      if (!authorised(req)) return sendJson(res, 401, { error: "Access key needed." });
      return await speech(req, res, await readBody(req));
    }
    if (req.method === "GET" || req.method === "HEAD") return await serveStatic(req, res, p);
    sendJson(res, 404, { error: "Not found" });
  } catch (e) {
    if (e instanceof BusyError) return sendJson(res, 503, { error: e.message }, { "Retry-After": "5" });
    if (e.code === "CANCELLED") return;
    if (!e.status) log({ error: e.stack?.split("\n").slice(0, 2).join(" ") });
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.status ? e.message : "Something went wrong." });
    else res.end();
  }
});

await cacheInit();
server.listen(CFG.port, CFG.host, () => log({
  listening: `http://${CFG.host}:${CFG.port}`, queue: CFG.maxQueue, key: CFG.token ? "on" : "off",
  idle_unload_min: CFG.idleMin, cache: `${(cacheBytes / 1048576).toFixed(0)}/${CFG.cacheMb} MB`,
}));
loadWorker().then(scheduleIdleUnload, (e) => log({ model: "load failed", msg: e.message }));

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { server.close(); process.exit(0); });
