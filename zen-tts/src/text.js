// Text front-end: cleans the input, works out which words are Hindi and which are
// English (Hinglish), writes everything in Devanagari the way an Indian speaker says it,
// and cuts the result into sentence-sized chunks for the voice.
import { readFileSync } from "node:fs";
import { englishWord } from "./g2p.js";
import { cleanText, indianNumberWords } from "./clean.js";
import { hindiNumber, hindiTime, spellLetters } from "./devanagari.js";

export { cleanText, indianNumberWords };

let LEX = { words: {}, ambiguous: new Set(), custom: {} };

export function loadLexicon(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const lower = (obj) => Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [k.toLowerCase(), v]));
  LEX = {
    words: lower(raw.words),
    custom: lower(raw.custom),
    ambiguous: new Set((raw.ambiguous || []).map((w) => w.toLowerCase())),
  };
}

// ---------- 1. Splitting ----------

function splitSentences(paragraph) {
  return paragraph
    .split(/(?<=[.!?…])\s+|\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------- 2. Language tagging ----------

const TOKEN = /([\u0900-\u097F\u200C\u200D]+)|(\d{1,2}:\d{2}|\d+(?:\.\d+)?(?:st|nd|rd|th)?)|([A-Za-z][A-Za-z'-]*)|([,;:.!?—…"()“”]|\s-\s)/g;

function tokenizeSentence(sentence) {
  const tokens = [];
  for (const m of sentence.matchAll(TOKEN)) {
    if (m[1]) tokens.push({ kind: "word", text: m[1], lang: "hi", hindi: m[1] });
    else if (m[2]) tokens.push({ kind: "num", text: m[2], lang: "amb" });
    else if (m[3]) {
      const lower = m[3].toLowerCase().replace(/'/g, "");
      if (LEX.custom[lower]) tokens.push({ kind: "word", text: m[3], lang: "hi", hindi: LEX.custom[lower], fixed: true });
      else if (LEX.ambiguous.has(lower) && LEX.words[lower]) tokens.push({ kind: "word", text: m[3], lang: "amb", hindi: LEX.words[lower] });
      else if (LEX.words[lower]) tokens.push({ kind: "word", text: m[3], lang: "hi", hindi: LEX.words[lower] });
      else tokens.push({ kind: "word", text: m[3], lang: "en" });
    } else if (m[4]) tokens.push({ kind: "punct", text: m[4].trim() === "-" ? "," : m[4] });
  }
  return tokens;
}

/**
 * Ambiguous words take the language of the words around them. Numbers then follow the
 * word right after them ("11 baje" is Hindi, "15 minutes" English), else the one before.
 */
function resolveAmbiguous(tokens) {
  const sure = (i, step) => {
    for (let j = i + step, d = 1; j >= 0 && j < tokens.length; j += step, d++) {
      const t = tokens[j];
      if (t.kind !== "punct" && t.lang !== "amb" && !t.fixed) return { lang: t.lang, d };
    }
    return null;
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.lang !== "amb" || t.kind === "num") continue;
    const L = sure(i, -1);
    const R = sure(i, +1);
    let lang;
    if (L && R && L.lang === R.lang) lang = L.lang;
    else if (L && R) lang = L.d <= R.d ? L.lang : R.lang;
    else lang = (L || R)?.lang || "en";
    t.resolved = lang;
  }
  for (const t of tokens) if (t.lang === "amb" && t.kind !== "num") t.lang = t.resolved;
  const wordAt = (i, step) => {
    for (let j = i + step; j >= 0 && j < tokens.length; j += step) {
      const t = tokens[j];
      if (t.kind === "punct" && /[.!?,]/.test(t.text)) return null; // don't look across a clause
      if (t.kind === "word") return t;
    }
    return null;
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "num") t.lang = (wordAt(i, +1) || wordAt(i, -1))?.lang || "en";
  }
}

// ---------- 3. Everything into Devanagari ----------

const english = (words) => words.split(/\s+/).filter(Boolean).map(englishWord).join(" ");

function numberToSpeech(text, lang) {
  const time = text.match(/^(\d{1,2}):(\d{2})$/);
  if (time) {
    const [h, m] = [Number(time[1]), Number(time[2])];
    if (lang === "hi") return hindiTime(h, m);
    // "10:30" -> ten thirty, "10:05" -> ten oh five, "10:00" -> ten
    const mm = m === 0 ? "" : m < 10 ? ` oh ${indianNumberWords(m)}` : ` ${indianNumberWords(m)}`;
    return english(indianNumberWords(h) + mm);
  }
  const ord = text.match(/^(\d+)(st|nd|rd|th)$/);
  if (ord) return english(ordinal(Number(ord[1])));
  const [whole, frac] = text.split(".");
  const n = Number(whole);
  let out = lang === "hi" ? hindiNumber(n) : english(indianNumberWords(n));
  if (frac) {
    const digits = frac.split("").map((d) => (lang === "hi" ? hindiNumber(+d) : english(indianNumberWords(+d))));
    out += (lang === "hi" ? " दशमलव " : ` ${englishWord("point")} `) + digits.join(" ");
  }
  return out;
}

function ordinal(n) {
  const special = { 1: "first", 2: "second", 3: "third", 5: "fifth", 8: "eighth", 9: "ninth", 12: "twelfth" };
  if (special[n]) return special[n];
  const w = indianNumberWords(n);
  return w.endsWith("y") ? `${w.slice(0, -1)}ieth` : `${w}th`;
}

function speakable(t) {
  if (t.kind === "num") return numberToSpeech(t.text, t.lang);
  if (t.lang === "hi") return t.hindi;
  // Short all-caps words (HR, GST, MIS) are spelt out, as Indian speakers do.
  if (/^[A-Z]{2,4}$/.test(t.text)) return spellLetters(t.text);
  return english(t.text.replace(/-/g, " "));
}

/** One sentence -> Devanagari text the voice reads. */
export function sentenceToDevanagari(sentence) {
  const tokens = tokenizeSentence(sentence);
  resolveAmbiguous(tokens);
  let out = "";
  for (const t of tokens) {
    if (t.kind === "punct") {
      const p = t.text === ";" || t.text === ":" || t.text === "—" ? "," : t.text;
      if (/[“("]/.test(p)) out += (out ? " " : "") + p;
      else out += p;
      continue;
    }
    const s = speakable(t);
    if (s) out += (out && !/[“("]$/.test(out) ? " " : "") + s;
  }
  out = out.replace(/\s+([,.!?…”)])/g, "$1").replace(/[…]/g, ".").replace(/,{2,}/g, ",").trim();
  out = out.replace(/\.$/, "।"); // the voice was trained on Hindi full stops
  if (out && !/[।!?]$/.test(out)) out += "।";
  return out;
}

// ---------- 4. Chunking ----------

const MAX_CHARS = 220; // longer sentences are split at commas, then at word gaps

function splitLong(s) {
  if (s.length <= MAX_CHARS) return [s];
  const pieces = [];
  let cur = "";
  for (const clause of s.split(/(?<=,)\s+/)) {
    const next = cur ? `${cur} ${clause}` : clause;
    if (next.length <= MAX_CHARS) { cur = next; continue; }
    if (cur) pieces.push(cur);
    cur = "";
    for (const word of clause.split(/\s+/)) {
      const n = cur ? `${cur} ${word}` : word;
      if (cur && n.length > MAX_CHARS) { pieces.push(cur); cur = word; } else cur = n;
    }
  }
  if (cur) pieces.push(cur);
  return pieces;
}

// Pauses after a chunk, in seconds, by how the sentence ends. A little variation
// (deterministic, from the text) so a long read doesn't tick like a metronome.
const PAUSE = { "।": 0.32, "?": 0.38, "!": 0.36, ",": 0.14, para: 0.6 };
function jitter(s) {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 0.85 + (h % 300) / 1000; // 0.85–1.15
}

/**
 * Text -> chunks { text, pause }: one sentence (or part of a long one) per chunk,
 * pause = seconds of silence after it.
 */
export function textToChunks(text) {
  const chunks = [];
  for (const para of cleanText(text).split(/\n\n+/)) {
    for (const sentence of splitSentences(para)) {
      const dev = sentenceToDevanagari(sentence);
      if (!dev || !/[\u0900-\u097F]/.test(dev)) continue;
      for (const piece of splitLong(dev)) {
        const end = piece.slice(-1);
        chunks.push({ text: piece, pause: (PAUSE[end] ?? PAUSE[","]) * jitter(piece) });
      }
    }
    if (chunks.length) chunks[chunks.length - 1].pause = PAUSE.para * jitter(para);
  }
  if (chunks.length) chunks[chunks.length - 1].pause = 0;
  return chunks;
}

export const _test = { tokenizeSentence, resolveAmbiguous, numberToSpeech };
