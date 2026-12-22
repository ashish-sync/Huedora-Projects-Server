// Text front-end: cleans the input, works out which words are Hindi and which are
// English (Hinglish), phonemises each run with the right language, and cuts the
// result into chunks the model can take.
import { readFileSync } from "node:fs";
import { phonemize } from "./g2p.js";
import { countTokens } from "./engine.js";
import { cleanText, indianNumberWords } from "./clean.js";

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

// ---------- 1. Cleaning: see clean.js ----------

// ---------- 2. Splitting ----------

function splitSentences(paragraph) {
  return paragraph
    .split(/(?<=[.!?…])\s+|\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------- 3. Language tagging ----------

const DEVANAGARI = /[\u0900-\u097F]/;
const TOKEN = /([\u0900-\u097F\u200C\u200D]+)|(\d{1,2}:\d{2}|\d+(?:\.\d+)?(?:st|nd|rd|th)?)|([A-Za-z][A-Za-z'-]*)|([,;:.!?—…"()“”]|\s-\s)/g;

function tokenizeSentence(sentence) {
  const tokens = [];
  for (const m of sentence.matchAll(TOKEN)) {
    if (m[1]) tokens.push({ kind: "word", text: m[1], lang: "hi" });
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

/** Ambiguous words and numbers take the language of the words around them. */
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
    if (t.lang !== "amb") continue;
    const L = sure(i, -1);
    const R = sure(i, +1);
    let lang;
    if (L && R && L.lang === R.lang) lang = L.lang;
    else if (L && R) lang = L.d <= R.d ? L.lang : R.lang;
    else lang = (L || R)?.lang || "en";
    t.resolved = lang;
  }
  for (const t of tokens) if (t.lang === "amb") t.lang = t.resolved;
}

function speakable(t) {
  if (t.kind === "num") {
    if (t.lang === "en" && /^\d+$/.test(t.text) && t.text.length >= 6) return indianNumberWords(Number(t.text));
    return t.text.replace(":", " ");
  }
  if (t.lang === "hi") return t.hindi || t.text;
  // Short all-caps words (HR, GST, MIS) are spelt out, as Indian speakers do.
  if (/^[A-Z]{2,3}$/.test(t.text)) return t.text.split("").join(" ");
  return t.text;
}

/** One sentence -> Kokoro phoneme string. */
export function sentenceToPhonemes(sentence, opts = {}) {
  const tokens = tokenizeSentence(sentence);
  resolveAmbiguous(tokens);

  let out = "";
  let run = [];
  let runLang = null;
  const flush = () => {
    if (!run.length) return;
    const ps = phonemize(run.join(" "), runLang, opts);
    if (ps) out += (out && !/[“("]$/.test(out) ? " " : "") + ps;
    run = [];
  };
  for (const t of tokens) {
    if (t.kind === "punct") {
      flush();
      if (/[“("]/.test(t.text) && !out.endsWith(" ")) out += out ? " " + t.text : t.text;
      else out += t.text;
      continue;
    }
    if (t.lang !== runLang) { flush(); runLang = t.lang; }
    run.push(speakable(t));
  }
  flush();
  out = out.replace(/\s+([,;:.!?…”)])/g, "$1").trim();
  if (out && !/[.!?…]$/.test(out)) out += ".";
  return out;
}

// ---------- 4. Chunking ----------

const TARGET_TOKENS = 300; // pack short sentences together up to this
const FIRST_TARGET = 120; // keep the first chunk short so streamed audio starts quickly
const HARD_LIMIT = 480;

function splitLong(ps, limit) {
  // Too long for one pass: cut at commas/semicolons first, then at word gaps.
  const pieces = [];
  let cur = "";
  for (const clause of ps.split(/(?<=[,;:—])\s+/)) {
    const next = cur ? `${cur} ${clause}` : clause;
    if (countTokens(next) <= limit) { cur = next; continue; }
    if (cur) pieces.push(cur);
    cur = "";
    for (const word of clause.split(/\s+/)) {
      const n = cur ? `${cur} ${word}` : word;
      if (cur && countTokens(n) > limit) { pieces.push(cur); cur = word; }
      else cur = n;
    }
  }
  if (cur) pieces.push(cur);
  return pieces;
}

/**
 * Text -> list of chunks: { phonemes, pause } where pause is seconds of silence after it.
 * @param {string} text
 * @param {{accent?: "in"|"us"}} opts
 */
export function textToChunks(text, opts = {}) {
  const chunks = [];
  const paragraphs = cleanText(text).split(/\n\n+/);
  for (const para of paragraphs) {
    let cur = "";
    const push = (pause) => { if (cur) chunks.push({ phonemes: cur, pause }); cur = ""; };
    for (const sentence of splitSentences(para)) {
      const ps = sentenceToPhonemes(sentence, opts);
      if (!ps) continue;
      const first = chunks.length === 0 && !cur;
      const limit = first ? FIRST_TARGET + 40 : HARD_LIMIT;
      for (const piece of countTokens(ps) > limit ? splitLong(ps, limit) : [ps]) {
        // Growing chunk sizes: quick first audio, then fewer, larger passes while it plays.
        const target = chunks.length === 0 ? FIRST_TARGET : chunks.length === 1 ? 200 : TARGET_TOKENS;
        const next = cur ? `${cur} ${piece}` : piece;
        if (cur && countTokens(next) > target) { push(0.08); cur = piece; }
        else cur = next;
      }
    }
    push(0.4);
  }
  if (chunks.length) chunks[chunks.length - 1].pause = 0;
  return chunks;
}

export const _test = { tokenizeSentence, resolveAmbiguous, DEVANAGARI };
