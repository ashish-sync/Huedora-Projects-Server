// Measures load time, speed and memory on this machine.
//   node scripts/bench.mjs [fp32|q8] [arena on|off]   ("off" = ZEN_LOW_MEMORY=1)
// Run it on the VPS to choose ZEN_MODEL. Each run is a fresh process, so RAM figures are clean.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initG2P } from "../src/g2p.js";
import { initEngine, synthesize } from "../src/engine.js";
import { loadLexicon, textToChunks } from "../src/text.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const variant = process.argv[2] || "fp32";
const arena = (process.argv[3] || "on") !== "off";
const mb = () => (process.memoryUsage().rss / 1048576).toFixed(0);

const SHORT = "Kal ki meeting 11 baje hai, please report ready rakhna.";
const LONG = "Good afternoon everyone. Aaj ke camp ki report ready hai. Total 42 patients aaye the, aur sab theek raha. Kal subah 9 baje next camp shuru hoga, isliye sab log time pe pahunch jaana. Koi bhi sawal ho toh mujhe call kar lena. Dhanyavaad!";

const base = mb();
let t = performance.now();
loadLexicon(path.join(ROOT, "data", "hinglish.json"));
await initG2P();
const g2pMb = mb();
await initEngine({ modelsDir: path.join(ROOT, "models"), variant, voiceFiles: ["hf_alpha"], lowMemory: !arena });
const loadMs = performance.now() - t;
const loadedMb = mb();

async function run(text) {
  const t0 = performance.now();
  let samples = 0;
  for (const c of textToChunks(text)) samples += (await synthesize(c.phonemes, "hf_alpha", 1)).length;
  return { ms: performance.now() - t0, secs: samples / 24000 };
}
await run(SHORT); // warm-up
const s = await run(SHORT);
const l = await run(LONG);
const peakMb = mb();
for (let i = 0; i < 3; i++) await run(LONG);
const afterMb = mb();

console.log(JSON.stringify({
  variant, arena,
  load_ms: Math.round(loadMs),
  rss_mb: { node: +base, with_espeak: +g2pMb, model_loaded: +loadedMb, after_long: +peakMb, after_4_long: +afterMb },
  short: `${s.secs.toFixed(1)}s audio in ${(s.ms / 1000).toFixed(1)}s (${(s.secs / (s.ms / 1000)).toFixed(2)}x)`,
  long: `${l.secs.toFixed(1)}s audio in ${(l.ms / 1000).toFixed(1)}s (${(l.secs / (l.ms / 1000)).toFixed(2)}x)`,
}));
