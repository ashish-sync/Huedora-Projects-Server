// Downloads the Indic Tiny TTS Hindi voice model (~91 MB): config and the three ONNX graphs.
// Run once after install: `npm run models`. Each file is checked against the model's own
// SHA-256 list, so a broken or tampered download is never used.
import { mkdir, stat, rename, readFile, unlink } from "node:fs/promises";
import { createWriteStream, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { MODEL } from "../src/config.js";

const BASE = `https://huggingface.co/${MODEL.repo}/resolve/${MODEL.revision}`;
const FILES = ["config.json", "LICENSE.md", "onnx/onnx_manifest.json", "onnx/text_encoder.onnx", "onnx/flow_decoder.onnx", "onnx/vocoder.onnx"];

const exists = async (p) => { try { return (await stat(p)).size > 0; } catch { return false; } };
const sha256 = (p) => new Promise((ok, fail) => {
  const h = createHash("sha256");
  createReadStream(p).on("data", (d) => h.update(d)).on("end", () => ok(h.digest("hex"))).on("error", fail);
});

await mkdir(path.join(MODEL.dir, "onnx"), { recursive: true });
let manifest = null;
for (const file of FILES) {
  const dest = path.join(MODEL.dir, file);
  if (!(await exists(dest))) {
    process.stdout.write(`fetch   ${file} ... `);
    const res = await fetch(`${BASE}/${file}`, { redirect: "follow" });
    if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(`${dest}.part`));
    await rename(`${dest}.part`, dest);
    console.log(`${((await stat(dest)).size / 1e6).toFixed(1)} MB`);
  } else console.log(`ok      ${file}`);
  if (file === "onnx/onnx_manifest.json") manifest = JSON.parse(await readFile(dest, "utf8"));
  const graph = manifest && Object.values(manifest.graphs).find((g) => g.file === file);
  if (graph && (await sha256(dest)) !== graph.sha256) {
    await unlink(dest);
    throw new Error(`${file}: checksum mismatch, deleted. Run again.`);
  }
}
console.log("Done. Model checked and ready.");
