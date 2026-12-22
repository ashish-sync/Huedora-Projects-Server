// The speech engine, run as a child process of the web server (one job at a time).
// A separate process because:
//  - onnxruntime blocks the thread it runs on; the web server must stay responsive;
//  - when the model is unloaded after idle time, the process exits and the OS gets
//    all its memory back (a worker thread left ~55 MB behind);
//  - a crash in native code can't take the web server down with it.
import { initTTS, speak, VOICES } from "./tts.js";

let cancelled = null; // id of a job the server asked to stop

process.on("message", async (m) => {
  if (m.type === "cancel") { cancelled = m.id; return; }
  if (m.type !== "job") return;
  const { id, ...req } = m;
  try {
    for await (const pcm of speak({ ...req, isCancelled: () => cancelled === id })) {
      process.send({ type: "piece", id, pcm });
      await new Promise(setImmediate); // let a "cancel" message in between chunks
    }
    process.send({ type: "done", id, rss: process.memoryUsage().rss });
  } catch (e) {
    process.send({ type: "error", id, code: e.code, message: e.message });
  }
});
process.on("disconnect", () => process.exit(0)); // server gone: don't linger

const { variant } = await initTTS();
for await (const _ of speak({ text: "Namaste.", voice: VOICES[0].id })) { /* warm-up */ }
process.send({ type: "ready", variant, rss: process.memoryUsage().rss });
