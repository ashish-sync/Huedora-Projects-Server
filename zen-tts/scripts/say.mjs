// Quick test from the command line:
//   node scripts/say.mjs "Kal ki meeting 11 baje hai" [aditi|arjun] [speed] [out.wav]
import { writeFile } from "node:fs/promises";
import { initTTS, speak, SAMPLE_RATE } from "../src/tts.js";
import { textToChunks } from "../src/text.js";
import { encodeWav, concat } from "../src/wav.js";

const [text = "Namaste! Aaj ka camp schedule ready hai.", voice = "aditi", speed = "1", out = "say.wav"] = process.argv.slice(2);
const t0 = performance.now();
await initTTS();
const load = performance.now() - t0;
for (const c of textToChunks(text)) console.log(`  ${c.text}  (+${c.pause.toFixed(2)} s)`);
const t1 = performance.now();
const parts = [];
for await (const p of speak({ text, voice, speed: Number(speed) })) parts.push(p);
const pcm = concat(parts);
const took = performance.now() - t1, secs = pcm.length / SAMPLE_RATE;
await writeFile(out, encodeWav(pcm, SAMPLE_RATE));
console.log(`load ${load.toFixed(0)} ms | synth ${took.toFixed(0)} ms for ${secs.toFixed(2)} s audio | ${(secs / (took / 1000)).toFixed(1)}x real time | rss ${(process.memoryUsage().rss / 1048576) | 0} MB -> ${out}`);
