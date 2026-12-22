// Ties the pieces together: config, voices, and text -> audio.
import path from "node:path";
import { initG2P } from "./g2p.js";
import { initEngine, synthesize } from "./engine.js";
import { loadLexicon, textToChunks } from "./text.js";
import { ROOT, VOICES, SAMPLE_RATE, clampSpeed } from "./config.js";

export { ROOT, VOICES, SAMPLE_RATE };

export async function initTTS({
  variant = process.env.ZEN_MODEL || "fp32",
  threads = Number(process.env.ZEN_THREADS) || 0,
  lowMemory = process.env.ZEN_LOW_MEMORY === "1",
} = {}) {
  loadLexicon(path.join(ROOT, "data", "hinglish.json"));
  await initG2P();
  await initEngine({
    modelsDir: path.join(ROOT, "models"),
    variant,
    voiceFiles: VOICES.map((v) => v.file),
    threads,
    lowMemory,
  });
  return { variant };
}

/**
 * Yields audio piece by piece (one chunk of sentences, then its pause), so callers
 * can stream it. Checks isCancelled between chunks so a closed tab frees the CPU.
 * @param {{text: string, voice: string, speed?: number, accent?: "in"|"us", isCancelled?: () => boolean}} req
 * @returns {AsyncGenerator<Float32Array>}
 */
export async function* speak({ text, voice, speed = 1, accent = "in", isCancelled = () => false }) {
  const v = VOICES.find((x) => x.id === voice) || VOICES[0];
  const s = clampSpeed(speed);
  for (const chunk of textToChunks(text, { accent })) {
    if (isCancelled()) throw Object.assign(new Error("cancelled"), { code: "CANCELLED" });
    yield await synthesize(chunk.phonemes, v.file, s);
    if (chunk.pause) yield new Float32Array(Math.round((chunk.pause / s) * SAMPLE_RATE));
  }
}
