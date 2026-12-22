// Indic Tiny TTS (Hindi) on CPU via onnxruntime-node.
// Model: sulabhkatiyar/indic-tiny-tts-hindi, CC-BY-4.0, trained on AI4Bharat Rasa (CC-BY-4.0).
// A port of the model's own reference runtime (indic_tiny_tts/export/onnx_infer.py):
// characters -> text encoder -> durations -> 4 flow-matching steps -> Vocos vocoder -> ISTFT.
import { readFile } from "node:fs/promises";
import path from "node:path";
import "./no-telemetry.js"; // must load before onnxruntime
import ort from "onnxruntime-node";
import { SAMPLE_RATE } from "./config.js";

export { SAMPLE_RATE };

let cfg = null;
let sessions = null;
let symbols = null;
let win = null;

export async function initEngine({ modelDir, threads = 0, lowMemory = false }) {
  cfg = JSON.parse(await readFile(path.join(modelDir, "config.json"), "utf8"));
  if (cfg.sample_rate !== SAMPLE_RATE) throw new Error(`Model is ${cfg.sample_rate} Hz, expected ${SAMPLE_RATE}`);
  symbols = new Map(cfg.vocab.symbols.map((s, i) => [s, i]));
  const opts = {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all",
    // Input length changes every request; memory-pattern planning would only pile up buffers.
    enableMemPattern: false,
    enableCpuMemArena: !lowMemory,
    interOpNumThreads: 1,
    ...(threads ? { intraOpNumThreads: threads } : {}),
  };
  const load = (name) => ort.InferenceSession.create(path.join(modelDir, "onnx", `${name}.onnx`), opts);
  const [enc, dec, voc] = await Promise.all([load("text_encoder"), load("flow_decoder"), load("vocoder")]);
  sessions = { enc, dec, voc };
  const N = cfg.vocoder.head.n_fft;
  win = Float64Array.from({ length: N }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N)); // periodic Hann
}

/** Voices the model has, e.g. { female: "hi_F", male: "hi_M" }. */
export const modelVoices = () => cfg.voices;

/** Devanagari text -> token ids with the blank (0) between characters, as in training. */
export function tokenize(text) {
  const ids = [0];
  for (const ch of text.normalize("NFD")) {
    const id = symbols.get("c:" + ch);
    if (id !== undefined) ids.push(id, 0); // characters the voice never saw are dropped
  }
  return ids;
}

// Seeded noise, so the same sentence always sounds the same (and caches stay consistent).
function noiseFor(text) {
  let s = 2166136261;
  for (const ch of text) s = Math.imul(s ^ ch.charCodeAt(0), 16777619) >>> 0;
  const rand = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) + 0.5) / 4294967296;
  return () => Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
}

const L = (arr, dims) => new ort.Tensor("int64", BigInt64Array.from(arr, BigInt), dims);
const F = (arr, dims) => new ort.Tensor("float32", arr, dims);

/**
 * @param {string} text one sentence in Devanagari
 * @param {string} voice "female" | "male"
 * @param {number} speed 0.5–2.0 (higher is faster)
 * @returns {Promise<Float32Array>} mono PCM at 24 kHz
 */
export async function synthesize(text, voice, speed = 1) {
  const ids = tokenize(text);
  if (ids.length < 3) return new Float32Array(0);
  const spkKey = cfg.voices[voice];
  if (!spkKey) throw new Error(`Voice not in model: ${voice}`);
  const syn = cfg.synthesis;
  const lengthScale = (syn.length_scale[spkKey] ?? 1) / speed;

  const e = await sessions.enc.run({
    tokens: L(ids, [1, ids.length]), token_lengths: L([ids.length], [1]),
    language: L([cfg.ids.language], [1]), speaker: L([cfg.ids.speakers[spkKey]], [1]),
    style: L([cfg.ids.styles[syn.style]], [1]),
  });

  // Durations and length regulation: frame j copies token i while cum[i-1] <= j < cum[i].
  const Tx = ids.length, C = e.mu_x.dims[1], mu = e.mu_x.data, logw = e.logw.data;
  const cum = new Float64Array(Tx);
  for (let i = 0, acc = 0; i < Tx; i++) cum[i] = acc += Math.ceil(Math.exp(logw[i])) * lengthScale;
  const yLen = Math.max(1, Math.trunc(cum[Tx - 1]));
  if (yLen < 2) return new Float32Array(0);
  const yPad = Math.ceil(yLen / 2) * 2;
  const muY = new Float32Array(C * yPad), mask = new Float32Array(yPad);
  for (let j = 0, i = 0; j < yLen; j++) {
    while (i < Tx && cum[i] <= j) i++;
    if (i >= Tx) break;
    mask[j] = 1;
    for (let c = 0; c < C; c++) muY[c * yPad + j] = mu[c * Tx + i];
  }

  // Flow matching: Euler steps from scaled noise to the mel spectrogram.
  const gauss = noiseFor(text + voice);
  const x = new Float32Array(C * yPad);
  for (let k = 0; k < x.length; k++) x[k] = gauss() * syn.temperature;
  const steps = syn.n_timesteps, dt = 1 / steps;
  const maskT = F(mask, [1, 1, yPad]), muT = F(muY, [1, C, yPad]);
  for (let s = 0; s < steps; s++) {
    const r = await sessions.dec.run({ x: F(x, [1, C, yPad]), mask: maskT, mu: muT, t: F(Float32Array.of(s * dt), [1]), cond: e.cond });
    const v = r.v.data;
    for (let k = 0; k < x.length; k++) x[k] += dt * v[k];
  }

  const [mean, std] = cfg.mel_stats;
  const mel = new Float32Array(C * yLen);
  for (let c = 0; c < C; c++) for (let j = 0; j < yLen; j++) mel[c * yLen + j] = x[c * yPad + j] * std + mean;
  const out = await sessions.voc.run({ mel: F(mel, [1, C, yLen]) });
  return istft(out.real.data, out.imag.data, out.real.dims[1], out.real.dims[2]);
}

// ---------- inverse STFT (equal to torch.istft, center=True, Hann window) ----------

function fftInPlace(re, im) { // radix-2, inverse direction (+i)
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

function istft(real, imag, bins, frames) {
  const N = cfg.vocoder.head.n_fft, hop = cfg.vocoder.head.hop_length;
  const total = N + hop * (frames - 1);
  const y = new Float64Array(total), env = new Float64Array(total);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let t = 0; t < frames; t++) {
    for (let k = 0; k < bins; k++) { re[k] = real[k * frames + t]; im[k] = imag[k * frames + t]; }
    im[0] = 0; im[bins - 1] = 0; // a real signal: DC and Nyquist have no imaginary part
    for (let k = 1; k < bins - 1; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
    fftInPlace(re, im);
    const off = t * hop;
    for (let n = 0; n < N; n++) { y[off + n] += (re[n] / N) * win[n]; env[off + n] += win[n] * win[n]; }
  }
  const pad = N / 2, len = total - 2 * pad, o = new Float32Array(len);
  for (let i = 0; i < len; i++) o[i] = Math.max(-1, Math.min(1, y[i + pad] / env[i + pad]));
  return o;
}
