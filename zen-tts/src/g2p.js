// Grapheme-to-phoneme: turns Hindi (Devanagari) or English text into the
// phoneme symbols Kokoro was trained on, using eSpeak-NG compiled to WebAssembly.
// In-process, no child processes, works the same on Windows and Linux.
//
// One eSpeak instance per language, each set once. Switching voice on a single
// instance leaked ~4 KB per switch (Hinglish switches many times per sentence);
// a second instance costs ~26 MB once and stays flat.
import initEspeak from "@echogarden/espeak-ng-emscripten";

const engines = {}; // lang -> (text) => raw phonemes

async function makeEngine(voice) {
  const mod = await initEspeak();
  const w = new mod.eSpeakNGWorker();
  w.set_voice(voice);
  const wrappers = mod.getCache(mod.VoidPtr);
  return (text) => {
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

export async function initG2P() {
  if (engines.hi) return;
  engines.hi = await makeEngine("hi");
  engines.en = await makeEngine("en-us");
}

// eSpeak multi-character phonemes -> Kokoro's single-symbol forms (same table misaki uses).
const UNIT_MAP = {
  "aɪ": "I", "aʊ": "W", "eɪ": "A", "oʊ": "O", "əʊ": "Q", "ɔɪ": "Y",
  "dʒ": "ʤ", "tʃ": "ʧ", "ts": "ʦ", "dz": "ʣ",
  "x": "kʰ", "ɬ": "l", "r": "ɾ",
};

// Indian English: how most Indian speakers realise English sounds.
// Applied per phoneme unit, on top of eSpeak's US English (which is rhotic, like en-IN).
const INDIAN_EN = {
  "t": "ʈ", "d": "ɖ", "ɾ": "ʈ", "ʔ": "ʈ",
  "θ": "tʰ", "ð": "d",
  "w": "ʋ", "v": "ʋ",
  "ɹ": "ɾ", "ɚ": "əɾ", "ɝ": "əɾ", "ɜː": "əɾ",
  "O": "oː", "A": "eː", "æ": "ɛ",
};

const STRESS = /^([ˈˌ]*)(.*)$/;

/**
 * Phonemise one run of same-language text (no sentence punctuation in it).
 * @param {string} text
 * @param {"hi"|"en"} lang
 * @param {{accent?: "in"|"us"}} [opts]
 */
export function phonemize(text, lang, opts = {}) {
  if (!text.trim()) return "";
  const raw = engines[lang === "hi" ? "hi" : "en"](text)
    .replace(/\([a-z-]+\)/g, "") // language-switch markers like (en)
    .replace(/\s*\|\s*/g, " "); // clause breaks; punctuation is handled by the caller
  const indian = lang === "en" && opts.accent !== "us";

  const words = raw.trim().split(/\s+/).map((word) =>
    word
      .split("_")
      .filter(Boolean)
      .map((unit) => {
        const [, stress, core] = unit.match(STRESS);
        let p = UNIT_MAP[core] ?? core;
        if (lang === "en" && core === "r") p = "ɹ";
        if (indian) p = INDIAN_EN[p] ?? p.replace(/ɹ/g, "ɾ"); // r-coloured vowels like ɑːɹ
        return stress + p;
      })
      .join("")
  );
  return words.join(" ").normalize("NFD");
}
