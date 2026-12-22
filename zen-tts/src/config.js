// Shared settings with no heavy imports, so the web server's main thread
// never loads onnxruntime or eSpeak (they live only in the engine process).
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SAMPLE_RATE = 24000;

// The voice model: Indic Tiny TTS, Hindi. Pinned to a commit so every install sounds the same.
export const MODEL = {
  id: "indic-tiny-hi",
  repo: "sulabhkatiyar/indic-tiny-tts-hindi",
  revision: "0ec944736087f6815201c3efc6403e58b24ae091",
  dir: path.join(ROOT, "models", "indic-tiny-hi"),
};

// Names are what users see; "speaker" is the model's voice. Both speak Hinglish and Indian English.
export const VOICES = [
  { id: "aditi", name: "Aditi", gender: "Female", speaker: "female" },
  { id: "arjun", name: "Arjun", gender: "Male", speaker: "male" },
];
// Voice ids from the earlier four-voice version keep working.
export const VOICE_ALIASES = { meera: "aditi", kabir: "arjun" };

export const SPEED = { min: 0.5, max: 2.0, default: 1.0 };

export function clampSpeed(speed) {
  const s = Number(speed);
  if (!Number.isFinite(s)) return SPEED.default;
  return Math.round(Math.min(SPEED.max, Math.max(SPEED.min, s)) * 100) / 100;
}
