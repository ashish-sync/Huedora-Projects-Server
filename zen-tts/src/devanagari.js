// Writes English words and numbers in Devanagari, the way an Indian speaker says them,
// so the Hindi voice can read Hinglish and Indian English. No dependencies.
//
// English words come in as eSpeak (US English) sound units, e.g. "whatsapp" -> w ʌ t s æ p,
// and go out as Hindi script: वॉट्सऐप. US English keeps the r sounds Indian English has;
// the few US-only sounds (flapped t, the father/bother merger) are fixed using the spelling.

// Vowels: [independent letter, sign after a consonant]. "a" is the inherent vowel (no sign).
const V = {
  a: ["अ", ""], aa: ["आ", "ा"], i: ["इ", "ि"], ii: ["ई", "ी"], u: ["उ", "ु"], uu: ["ऊ", "ू"],
  e: ["ए", "े"], ai: ["ऐ", "ै"], o: ["ओ", "ो"], au: ["औ", "ौ"], O: ["ऑ", "ॉ"],
};

const C = {
  p: "प", b: "ब", t: "ट", d: "ड", k: "क", ɡ: "ग", g: "ग", f: "फ़", v: "व", w: "व", θ: "थ", ð: "द",
  s: "स", z: "ज़", ʃ: "श", ʒ: "ज़", h: "ह", m: "म", n: "न", ŋ: "ङ", l: "ल", ɫ: "ल", ɹ: "र", r: "र",
  j: "य", tʃ: "च", dʒ: "ज", ʔ: "ट", x: "ख़", ç: "ह",
};
const NASAL = new Set(["न", "म", "ङ"]);
const SEMI = new Set(["य", "र", "ल", "व", "ह"]);

// Sound unit -> sequence of {c} / {v}. Indian English values.
const UNIT = {
  "iː": [{ v: "ii" }], i: [{ v: "ii" }], "ɪ": [{ v: "i" }], "ᵻ": [{ v: "i" }],
  "eɪ": [{ v: "e" }], "ɛ": [{ v: "e" }], "æ": [{ v: "ai" }], "ʌ": [{ v: "a" }], "ə": [{ v: "a" }], "ɐ": [{ v: "a" }],
  "ɑː": [{ v: "aa" }], "ɑ": [{ v: "aa" }], "ɒ": [{ v: "O" }], "ɔː": [{ v: "O" }], "ɔ": [{ v: "O" }],
  "oʊ": [{ v: "o" }], "əʊ": [{ v: "o" }], "ʊ": [{ v: "u" }], "uː": [{ v: "uu" }], u: [{ v: "uu" }],
  "aɪ": [{ v: "aa" }, { v: "i" }], "aʊ": [{ v: "aa" }, { v: "u" }], "ɔɪ": [{ v: "O", oi: true }, { c: "य" }],
  "aɪə": [{ v: "aa" }, { v: "i" }],
  "ɚ": [{ v: "a" }, { c: "र" }], "ɜː": [{ v: "a" }, { c: "र" }], "ɝ": [{ v: "a" }, { c: "र" }],
  "ɑːɹ": [{ v: "aa" }, { c: "र" }], "ɔːɹ": [{ v: "O" }, { c: "र" }], "oːɹ": [{ v: "o" }, { c: "र" }],
  "ɛɹ": [{ v: "e" }, { c: "य" }, { v: "a" }, { c: "र" }], "ɪɹ": [{ v: "i" }, { c: "य" }, { v: "a" }, { c: "र" }],
  "ʊɹ": [{ v: "u" }, { v: "a" }, { c: "र" }], "aɪɚ": [{ v: "aa" }, { c: "य" }, { v: "a" }, { c: "र" }],
  "aʊɚ": [{ v: "aa" }, { c: "व" }, { v: "a" }, { c: "र" }],
};

/**
 * One English word's eSpeak units -> Devanagari.
 * @param {string[]} units e.g. ["w","ˈʌ","t","s","æ","p"]
 * @param {string} spelling the word as written, for the few sounds US English merges
 */
export function unitsToDevanagari(units, spelling = "") {
  const word = spelling.toLowerCase();
  const core = units.map((u) => u.replace(/[ˈˌ]/g, "")).filter(Boolean);
  // Flapped t/d (US "water", "ready"): take t or d from the spelling, in order.
  const tdLetters = word.replace(/th/g, "").replace(/[^td]/g, "").split("");
  let tdIndex = 0;
  const seq = [];
  core.forEach((u, idx) => {
    if (u === "t" || u === "d" || u === "ɾ") {
      const letter = tdLetters[tdIndex++];
      seq.push({ c: u === "ɾ" ? (letter === "d" ? "ड" : "ट") : C[u] });
      return;
    }
    // US merges "hot" and "father": Indian English says ऑ when the spelling has an o (or wa/wha).
    if ((u === "ɑː" || u === "ɑ") && (/o(?![ouaw])/.test(word) || /wh?a/.test(word))) { seq.push({ v: "O" }); return; }
    if (u === "ʌ" && /wh?a/.test(word) && core[idx - 1] === "w") { seq.push({ v: "O" }); return; }
    // "more", "board", "four": ो rather than ॉ.
    if (u === "ɔːɹ" && /(oar|oor|ore|our)/.test(word)) { seq.push(...UNIT["oːɹ"]); return; }
    if (UNIT[u]) { seq.push(...UNIT[u]); return; }
    if (C[u]) { seq.push({ c: C[u] }); return; }
    // Unknown unit: try it letter by letter (eSpeak sometimes joins sounds).
    for (const ch of u) if (UNIT[ch]) seq.push(...UNIT[ch]); else if (C[ch]) seq.push({ c: C[ch] });
  });
  // Word-final schwa is said as आ in Indian English: data डेटा, camera कैमरा, agenda एजेंडा.
  if (seq.filter((x) => x.v).length > 1 && seq[seq.length - 1].v === "a" && seq[seq.length - 2].c) seq[seq.length - 1] = { v: "aa" };
  // "oi" inside a word: इनवॉइस; at the end: बॉय.
  for (let i = 0; i < seq.length - 1; i++) if (seq[i].oi && seq[i + 1].c === "य" && i + 2 < seq.length) seq[i + 1] = { v: "i" };
  return spell(seq);
}

/** {c}/{v} sequence -> Devanagari syllables. */
function spell(seq) {
  let out = "";
  for (let i = 0; i < seq.length; i++) {
    const s = seq[i];
    const next = seq[i + 1];
    if (s.v) { out += V[s.v][0]; continue; } // vowel not after a consonant: full letter
    const base = s.c === "ङ" ? "ंग" : s.c;
    if (next?.v) { out += base + V[next.v][1]; i++; continue; }
    const prevVowel = i > 0 && !!seq[i - 1].v; // consonant+vowel pairs are consumed together
    if (next?.c) {
      // n/m before a consonant after a vowel: anusvara (कैंप, सेंटर), except before य र ल व ह
      if (NASAL.has(s.c) && i > 0 && prevVowel && !SEMI.has(next.c)) { out += "ं"; continue; }
      out += (s.c === "ङ" ? "ं" : s.c + "्");
      if (s.c === "ङ" && next.c !== "क" && next.c !== "ग") out += "ग्";
      continue;
    }
    // word end
    out += s.c === "ङ" ? "ंग" : s.c;
  }
  return out;
}

// ---------- letters (for acronyms like GST, MIS, HR) ----------

const LETTERS = {
  a: "ए", b: "बी", c: "सी", d: "डी", e: "ई", f: "एफ़", g: "जी", h: "एच", i: "आई", j: "जे", k: "के", l: "एल", m: "एम",
  n: "एन", o: "ओ", p: "पी", q: "क्यू", r: "आर", s: "एस", t: "टी", u: "यू", v: "वी", w: "डबल्यू", x: "एक्स", y: "वाई", z: "ज़ेड",
};
export const spellLetters = (word) => word.toLowerCase().split("").map((ch) => LETTERS[ch] || "").filter(Boolean).join(" ");

// ---------- Hindi numbers ----------

const HI = ("शून्य एक दो तीन चार पाँच छह सात आठ नौ दस ग्यारह बारह तेरह चौदह पंद्रह सोलह सत्रह अठारह उन्नीस "
  + "बीस इक्कीस बाईस तेईस चौबीस पच्चीस छब्बीस सत्ताईस अट्ठाईस उनतीस तीस इकतीस बत्तीस तैंतीस चौंतीस पैंतीस छत्तीस सैंतीस अड़तीस उनतालीस "
  + "चालीस इकतालीस बयालीस तैंतालीस चवालीस पैंतालीस छियालीस सैंतालीस अड़तालीस उनचास पचास इक्यावन बावन तिरेपन चौवन पचपन छप्पन सत्तावन अट्ठावन उनसठ "
  + "साठ इकसठ बासठ तिरेसठ चौंसठ पैंसठ छियासठ सड़सठ अड़सठ उनहत्तर सत्तर इकहत्तर बहत्तर तिहत्तर चौहत्तर पचहत्तर छिहत्तर सतहत्तर अठहत्तर उन्यासी "
  + "अस्सी इक्यासी बयासी तिरासी चौरासी पचासी छियासी सत्तासी अट्ठासी नवासी नब्बे इक्यानवे बानवे तिरानवे चौरानवे पचानवे छियानवे सत्तानवे अट्ठानवे निन्यानवे").split(" ");

function hiBelow1000(n) {
  const parts = [];
  if (n >= 100) { parts.push(`${HI[Math.floor(n / 100)]} सौ`); n %= 100; }
  if (n > 0 || !parts.length) parts.push(HI[n]);
  return parts.join(" ");
}

/** 250000 -> "दो लाख पचास हज़ार" */
export function hindiNumber(n) {
  n = Math.floor(n);
  if (n < 1000) return hiBelow1000(n);
  const parts = [];
  const crore = Math.floor(n / 1e7), lakh = Math.floor((n % 1e7) / 1e5), th = Math.floor((n % 1e5) / 1000), rest = n % 1000;
  if (crore) parts.push(`${hindiNumber(crore)} करोड़`);
  if (lakh) parts.push(`${HI[lakh]} लाख`);
  if (th) parts.push(`${HI[th]} हज़ार`);
  if (rest) parts.push(hiBelow1000(rest));
  return parts.join(" ");
}

/** "10:30" in Hindi the way people say it: साढ़े दस, सवा दस, पौने ग्यारह, दस बजकर पाँच मिनट */
export function hindiTime(h, m) {
  const next = h % 12 + 1;
  if (m === 0) return HI[h] || hindiNumber(h);
  if (m === 30) return h === 1 ? "डेढ़" : h === 2 ? "ढाई" : `साढ़े ${hindiNumber(h)}`;
  if (m === 15) return `सवा ${hindiNumber(h)}`;
  if (m === 45) return next === 2 ? "पौने दो" : `पौने ${hindiNumber(next)}`;
  return `${hindiNumber(h)} बजकर ${hindiNumber(m)} मिनट`;
}
