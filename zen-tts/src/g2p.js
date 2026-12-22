// English words -> how they sound, using eSpeak-NG (US English) compiled to WebAssembly.
// In-process, works the same on Windows and Linux. Only English goes through here:
// Hindi is already in Devanagari, which the voice reads directly.
import initEspeak from "@echogarden/espeak-ng-emscripten";
import { unitsToDevanagari } from "./devanagari.js";

let toPhonemes = null;

export async function initG2P() {
  if (toPhonemes) return;
  const mod = await initEspeak();
  const w = new mod.eSpeakNGWorker();
  w.set_voice("en-us"); // set once: switching voices leaked memory
  const wrappers = mod.getCache(mod.VoidPtr);
  toPhonemes = (text) => {
    const p = w.text_to_phonemes(text, 1);
    const heap = mod.HEAPU8;
    let end = p.ptr;
    while (heap[end]) end++;
    const out = Buffer.from(heap.subarray(p.ptr, end)).toString("utf8");
    // eSpeak allocates a new string per call and the binding caches a wrapper for it.
    mod._free(p.ptr);
    delete wrappers[p.ptr];
    return out;
  };
}

const cache = new Map(); // word -> Devanagari (common words repeat a lot)
const CACHE_MAX = 5000;

/** One English word -> Devanagari, as an Indian speaker says it. */
export function englishWord(word) {
  const key = word.toLowerCase();
  let hit = cache.get(key);
  if (hit !== undefined) return hit;
  const raw = toPhonemes(key).replace(/\([a-z-]+\)/g, "").replace(/\|/g, " ").trim();
  // eSpeak may split a word (e.g. "dashboard" stays one, "e-mail" becomes two): spell each part.
  hit = raw.split(/\s+/).filter(Boolean).map((part) => unitsToDevanagari(part.split("_"), key)).join(" ");
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, hit);
  return hit;
}
