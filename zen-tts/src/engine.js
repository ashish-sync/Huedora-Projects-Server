// Kokoro-82M inference on CPU via onnxruntime-node.
import { readFile } from "node:fs/promises";
import path from "node:path";
import "./no-telemetry.js"; // must load before onnxruntime
import ort from "onnxruntime-node";
import { SAMPLE_RATE } from "./config.js";

export { SAMPLE_RATE };
const STYLE_DIM = 256;
const MAX_TOKENS = 510; // model limit, excluding the two pad tokens

let session = null;
let vocab = null;
let vocabRegex = null;
const voices = new Map();

export async function initEngine({ modelsDir, variant, voiceFiles, threads, lowMemory = false, sessionOptions = {} }) {
  const tok = JSON.parse(await readFile(path.join(modelsDir, "tokenizer.json"), "utf8"));
  vocab = tok.model.vocab;
  vocabRegex = new RegExp(tok.normalizer.pattern.Regex, "g");

  for (const file of voiceFiles) {
    const buf = await readFile(path.join(modelsDir, "voices", `${file}.bin`));
    voices.set(file, new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
  }

  session = await ort.InferenceSession.create(path.join(modelsDir, `model-${variant}.onnx`), {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all",
    // Input length changes every request, so memory-pattern planning only piles up
    // buffers (RAM kept climbing past 800 MB). Off: RAM levels off, no speed loss measured.
    enableMemPattern: false,
    // The arena reuses memory between requests (~35% faster). Low-memory mode turns it off
    // and saves ~200 MB (fp32 ~430 MB total, q8 ~220 MB).
    enableCpuMemArena: !lowMemory,
    // One job at a time. Default lets onnxruntime pick (physical cores), which measured fastest.
    ...(threads ? { intraOpNumThreads: threads } : {}),
    interOpNumThreads: 1,
    ...sessionOptions,
  });
}

/** Phoneme string -> token ids (unknown symbols dropped, as Kokoro's tokenizer does). */
export function tokenize(phonemes) {
  const clean = phonemes.replace(vocabRegex, "");
  const ids = [];
  for (const ch of clean) {
    const id = vocab[ch];
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

export function countTokens(phonemes) {
  return tokenize(phonemes).length;
}

export const MAX_CHUNK_TOKENS = MAX_TOKENS;

/**
 * @param {string} phonemes
 * @param {string} voiceFile e.g. "hf_alpha"
 * @param {number} speed 0.5–2.0
 * @returns {Promise<Float32Array>} mono PCM at 24 kHz
 */
export async function synthesize(phonemes, voiceFile, speed) {
  const ids = tokenize(phonemes).slice(0, MAX_TOKENS);
  if (!ids.length) return new Float32Array(0);
  const voice = voices.get(voiceFile);
  if (!voice) throw new Error(`Voice not loaded: ${voiceFile}`);

  // Kokoro picks the style vector by sequence length.
  const row = Math.min(ids.length, voice.length / STYLE_DIM - 1);
  const style = voice.slice(row * STYLE_DIM, (row + 1) * STYLE_DIM);

  const input = BigInt64Array.from([0, ...ids, 0], (n) => BigInt(n));
  const out = await session.run({
    input_ids: new ort.Tensor("int64", input, [1, input.length]),
    style: new ort.Tensor("float32", style, [1, STYLE_DIM]),
    speed: new ort.Tensor("float32", Float32Array.from([speed]), [1]),
  });
  return out.waveform.data;
}
