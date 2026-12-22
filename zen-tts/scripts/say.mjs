// Command-line test: node scripts/say.mjs "text" [voice] [speed] [out.wav]
// Prints the phonemes too, which helps when tuning data/hinglish.json.
import { writeFile } from "node:fs/promises";
import { initTTS, speak, SAMPLE_RATE } from "../src/tts.js";
import { textToChunks } from "../src/text.js";
import { encodeWav, concat } from "../src/wav.js";

const [text = "Namaste! Aaj ki meeting 5 baje hai, please time pe aa jana.", voice = "aditi", speed = "1", out = "out.wav"] = process.argv.slice(2);
const t0 = performance.now();
await initTTS();
const t1 = performance.now();
for (const c of textToChunks(text)) console.log(`[${c.pause}s] ${c.phonemes}`);
const parts = [];
for await (const p of speak({ text, voice, speed: Number(speed) })) parts.push(p);
const pcm = concat(parts);
const t2 = performance.now();
await writeFile(out, encodeWav(pcm, SAMPLE_RATE));
const seconds = pcm.length / SAMPLE_RATE;
console.log(`load ${(t1 - t0).toFixed(0)} ms | synth ${(t2 - t1).toFixed(0)} ms for ${seconds.toFixed(2)} s audio | ${(seconds / ((t2 - t1) / 1000)).toFixed(2)}x real time -> ${out}`);
