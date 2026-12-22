// Downloads the Kokoro-82M ONNX model, its tokenizer and the four Hindi voices.
// Run once after install: `npm run models` (or `node scripts/download-models.mjs q8`).
// Variants: fp32 (best quality, ~326 MB file, ~430 MB RAM) or q8 (~92 MB file, ~220 MB RAM, measurably different sound).
// fp16 is not offered: same RAM and speed as fp32 on CPU, and it produced invalid audio in testing.
import { mkdir, stat, rename } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "models");
const REPO = "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main";

const VARIANTS = {
  fp32: "onnx/model.onnx",
  q8: "onnx/model_quantized.onnx",
};
const variant = process.argv[2] || process.env.ZEN_MODEL || "fp32";
if (!VARIANTS[variant]) {
  console.error(`Unknown variant "${variant}". Use one of: ${Object.keys(VARIANTS).join(", ")}`);
  process.exit(1);
}

const files = [
  [VARIANTS[variant], `model-${variant}.onnx`],
  ["tokenizer.json", "tokenizer.json"],
  ...["hf_alpha", "hf_beta", "hm_omega", "hm_psi"].map((v) => [`voices/${v}.bin`, `voices/${v}.bin`]),
];

async function exists(p) {
  try { return (await stat(p)).size > 0; } catch { return false; }
}

await mkdir(path.join(DIR, "voices"), { recursive: true });
for (const [remote, local] of files) {
  const dest = path.join(DIR, local);
  if (await exists(dest)) { console.log(`ok      ${local}`); continue; }
  process.stdout.write(`fetch   ${local} ... `);
  const res = await fetch(`${REPO}/${remote}`, { redirect: "follow" });
  if (!res.ok) throw new Error(`${remote}: HTTP ${res.status}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  await rename(tmp, dest);
  console.log(`${((await stat(dest)).size / 1e6).toFixed(1)} MB`);
}
console.log(`Done. Start with ZEN_MODEL=${variant}.`);
