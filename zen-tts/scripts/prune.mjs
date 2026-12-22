// Run once after `npm ci` (npm run prune): onnxruntime-node ships binaries for every OS and CPU
// (~295 MB). Keep only the one this machine uses (Linux x64: ~46 MB).
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "node_modules", "onnxruntime-node", "bin", "napi-v6");

let removed = 0;
try {
  for (const os of await readdir(BIN)) {
    for (const arch of await readdir(path.join(BIN, os))) {
      if (os === process.platform && arch === process.arch) continue;
      await rm(path.join(BIN, os, arch), { recursive: true, force: true });
      removed++;
    }
  }
  console.log(`zen-tts: kept onnxruntime for ${process.platform}/${process.arch}, removed ${removed} other builds.`);
} catch (e) {
  console.log(`zen-tts: nothing to prune (${e.code || e.message}).`);
}
