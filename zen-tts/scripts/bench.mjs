// Measures load time, speed and memory on this machine.
//   node scripts/bench.mjs [arena on|off]   ("off" = ZEN_LOW_MEMORY=1, less RAM, a bit slower)
// Each run is a fresh process, so RAM figures are clean.
import { initTTS, speak, SAMPLE_RATE } from "../src/tts.js";

const lowMemory = (process.argv[2] || "on") === "off";
const mb = () => (process.memoryUsage().rss / 1048576).toFixed(0);
const SHORT = "Kal ki meeting 11 baje hai, please report ready rakhna.";
const LONG = "Good afternoon everyone. Aaj ke camp ki report ready hai. Total 42 patients aaye the, aur sab theek raha. Kal subah 9 baje next camp shuru hoga, isliye sab log time pe pahunch jaana. Koi bhi sawal ho toh mujhe call kar lena. Dhanyavaad!";

const base = mb();
let t = performance.now();
await initTTS({ lowMemory });
console.log(`arena=${lowMemory ? "off" : "on"} | start ${base} MB | loaded in ${(performance.now() - t).toFixed(0)} ms, ${mb()} MB`);
for (const [name, text] of [["short", SHORT], ["long", LONG], ["long again", LONG]]) {
  t = performance.now();
  let n = 0;
  for await (const p of speak({ text, voice: "aditi" })) n += p.length;
  const took = (performance.now() - t) / 1000, secs = n / SAMPLE_RATE;
  console.log(`${name.padEnd(10)} ${secs.toFixed(1)} s audio in ${took.toFixed(2)} s = ${(secs / took).toFixed(1)}x real time | ${mb()} MB`);
}
