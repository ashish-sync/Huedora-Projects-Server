// Shared settings with no heavy imports, so the web server's main thread
// never loads onnxruntime or eSpeak (they live only in the worker).
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SAMPLE_RATE = 24000;

// Two female and two male voices. Names are what users see; files are Kokoro's Hindi voices.
export const VOICES = [
  { id: "aditi", name: "Aditi", gender: "Female", file: "hf_alpha" },
  { id: "meera", name: "Meera", gender: "Female", file: "hf_beta" },
  { id: "arjun", name: "Arjun", gender: "Male", file: "hm_omega" },
  { id: "kabir", name: "Kabir", gender: "Male", file: "hm_psi" },
];

export const SPEED = { min: 0.5, max: 2.0, default: 1.0 };

export function clampSpeed(speed) {
  const s = Number(speed);
  if (!Number.isFinite(s)) return SPEED.default;
  return Math.round(Math.min(SPEED.max, Math.max(SPEED.min, s)) * 100) / 100;
}
