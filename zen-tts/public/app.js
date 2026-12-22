// Zen Voice page. Streams audio from the server and plays it while it is being made,
// then offers the whole clip for replay and download.
const $ = (id) => document.getElementById(id);
const els = {
  voices: $("voices"), text: $("text"), count: $("count"), speed: $("speed"), speedVal: $("speed-val"),
  speedReset: $("speed-reset"), go: $("go"), stop: $("stop"), status: $("status"), result: $("result"),
  player: $("player"), download: $("download"), meta: $("meta"), keyDialog: $("key-dialog"), keyInput: $("key-input"),
};

const PREVIEW = {
  Female: "Namaste! Main Zen hoon. Bataiye, aaj main aapki kya madad kar sakti hoon?",
  Male: "Namaste! Main Zen hoon. Bataiye, aaj main aapki kya madad kar sakta hoon?",
};
const PLAY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9-5.5z" fill="currentColor"/></svg>';
const STOP_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor"/></svg>';

const store = {
  get: (k, d) => { try { return localStorage.getItem(`zen.${k}`) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(`zen.${k}`, v); } catch { /* private mode */ } },
};

let config = { voices: [], maxChars: 3000, needsKey: false };
let current = null; // { controller, live, button }
let audioCtx = null;
let lastUrl = null;

// ---------- setup ----------

async function init() {
  try {
    const r = await fetch("api/voices");
    config = await r.json();
  } catch {
    return setStatus("Can't reach Zen right now. Please refresh in a moment.", true);
  }
  const saved = store.get("voice", config.voices[0]?.id);
  els.voices.innerHTML = "";
  for (const v of config.voices) {
    const card = document.createElement("div");
    card.className = "voice";
    card.innerHTML = `
      <input type="radio" name="voice" id="v-${v.id}" value="${v.id}">
      <label for="v-${v.id}"><span class="name">${v.name}</span><span class="tag">${v.gender}</span></label>
      <button type="button" class="play" aria-label="Preview ${v.name}" title="Preview ${v.name}">${PLAY_ICON}</button>`;
    const radio = card.querySelector("input");
    radio.checked = v.id === saved;
    radio.addEventListener("change", () => store.set("voice", v.id));
    card.addEventListener("click", () => { radio.checked = true; store.set("voice", v.id); });
    card.querySelector(".play").addEventListener("click", (e) => { e.stopPropagation(); preview(v, e.currentTarget); });
    els.voices.append(card);
  }
  if (!els.voices.querySelector("input:checked")) els.voices.querySelector("input")?.click();

  els.speed.value = store.get("speed", "1");
  showSpeed();
  updateCount();
}

function selectedVoice() {
  return els.voices.querySelector("input:checked")?.value || config.voices[0]?.id;
}

function showSpeed() {
  els.speedVal.textContent = `${Number(els.speed.value).toFixed(2)}×`;
}

function updateCount() {
  const n = els.text.value.length;
  els.count.textContent = `${n} / ${config.maxChars}`;
  els.count.classList.toggle("over", n > config.maxChars);
}

function setStatus(msg, error = false) {
  els.status.textContent = msg;
  els.status.classList.toggle("error", error);
}

function setBusy(busy) {
  els.go.disabled = busy;
  els.stop.hidden = !busy;
  for (const b of els.voices.querySelectorAll(".play")) b.disabled = busy && b !== current?.button;
}

// ---------- audio ----------

function getAudioContext() {
  // Created inside a click so iPhone/Safari allow sound.
  audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

function livePlayer(ctx, rate) {
  let at = 0;
  const nodes = [];
  return {
    push(int16) {
      if (!int16.length) return;
      const buf = ctx.createBuffer(1, int16.length, rate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < int16.length; i++) ch[i] = int16[i] / 32768;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      at = Math.max(at, ctx.currentTime + 0.06);
      src.start(at);
      at += buf.duration;
      nodes.push(src);
    },
    remaining: () => Math.max(0, at - ctx.currentTime),
    stop() { for (const n of nodes) { try { n.stop(); } catch { /* not started */ } } },
  };
}

function wavBlob(pieces, rate) {
  const samples = pieces.reduce((n, p) => n + p.length, 0);
  const head = new DataView(new ArrayBuffer(44));
  const str = (o, s) => [...s].forEach((c, i) => head.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); head.setUint32(4, 36 + samples * 2, true); str(8, "WAVE"); str(12, "fmt ");
  head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, 1, true);
  head.setUint32(24, rate, true); head.setUint32(28, rate * 2, true); head.setUint16(32, 2, true);
  head.setUint16(34, 16, true); str(36, "data"); head.setUint32(40, samples * 2, true);
  return new Blob([head, ...pieces], { type: "audio/wav" });
}

// Server frames: 1 byte type, 4 byte little-endian length, payload.
async function readFrames(body, onFrame) {
  const reader = body.getReader();
  let buf = new Uint8Array(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const next = new Uint8Array(buf.length + value.length);
    next.set(buf);
    next.set(value, buf.length);
    buf = next;
    while (buf.length >= 5) {
      const len = new DataView(buf.buffer, buf.byteOffset + 1, 4).getUint32(0, true);
      if (buf.length < 5 + len) break;
      onFrame(String.fromCharCode(buf[0]), buf.slice(5, 5 + len));
      buf = buf.slice(5 + len);
    }
  }
}

// ---------- requests ----------

function headers() {
  const h = { "Content-Type": "application/json" };
  const key = store.get("key", "");
  if (key) h["X-Zen-Key"] = key;
  return h;
}

function askForKey() {
  return new Promise((resolve) => {
    els.keyInput.value = "";
    els.keyDialog.showModal();
    els.keyDialog.addEventListener("close", () => {
      const ok = els.keyDialog.returnValue === "ok" && els.keyInput.value.trim();
      if (ok) store.set("key", els.keyInput.value.trim());
      resolve(!!ok);
    }, { once: true });
  });
}

/**
 * Asks the server for speech and plays it live.
 * @returns {Promise<{pieces: Int16Array[], rate: number, cached: boolean, ms: number} | null>}
 */
async function speak({ text, voice, speed, button = null }) {
  const ctx = getAudioContext();
  const controller = new AbortController();
  current = { controller, live: null, button };
  setBusy(true);
  const t0 = performance.now();
  try {
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await fetch("api/tts/stream", { method: "POST", headers: headers(), body: JSON.stringify({ text, voice, speed }), signal: controller.signal });
      if (res.status !== 401) break;
      if (!(await askForKey())) { setStatus("An access key is needed to make audio.", true); return null; }
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      setStatus(err.error || "Something went wrong. Please try again.", true);
      return null;
    }
    const rate = Number(res.headers.get("X-Sample-Rate")) || 24000;
    const live = (current.live = livePlayer(ctx, rate));
    const pieces = [];
    let cached = false;
    let failed = null;
    setStatus("Starting…");
    await readFrames(res.body, (type, payload) => {
      if (type === "Q") {
        const { position, waking } = JSON.parse(new TextDecoder().decode(payload));
        if (waking) setStatus("Waking Zen up, a few seconds…");
        else setStatus(position > 0 ? `Waiting for your turn (${position} ahead)…` : "Making audio…");
      } else if (type === "A") {
        const pcm = new Int16Array(payload.buffer, payload.byteOffset, payload.byteLength / 2);
        pieces.push(pcm);
        live.push(pcm);
        setStatus("Playing while the rest is made…");
      } else if (type === "D") {
        cached = JSON.parse(new TextDecoder().decode(payload)).cached;
      } else if (type === "E") {
        failed = new TextDecoder().decode(payload);
      }
    });
    if (failed) { setStatus(failed, true); return null; }
    if (!pieces.length) { setStatus("Nothing to read in that text.", true); return null; }
    return { pieces, rate, cached, ms: performance.now() - t0 };
  } catch (e) {
    if (e.name === "AbortError") setStatus("Stopped.");
    else setStatus("Connection lost. Please try again.", true);
    return null;
  } finally {
    // Keep the Stop button while queued audio is still playing.
    const live = current?.live;
    const wait = live ? live.remaining() : 0;
    const mine = current;
    setTimeout(() => {
      if (current === mine) { current = null; setBusy(false); resetPlayButtons(); }
    }, controller.signal.aborted ? 0 : wait * 1000);
  }
}

function stopAll() {
  if (!current) return;
  current.controller.abort();
  current.live?.stop();
  current = null;
  setBusy(false);
  resetPlayButtons();
  setStatus("Stopped.");
}

function resetPlayButtons() {
  for (const b of els.voices.querySelectorAll(".play")) { b.innerHTML = PLAY_ICON; b.disabled = false; }
}

// ---------- actions ----------

async function generate() {
  if (current) return;
  const text = els.text.value.trim();
  if (!text) { setStatus("Please type some text first.", true); els.text.focus(); return; }
  if (text.length > config.maxChars) { setStatus(`Please shorten the text to ${config.maxChars} characters.`, true); return; }
  els.player.pause();
  const out = await speak({ text, voice: selectedVoice(), speed: Number(els.speed.value) });
  if (!out) return;
  const blob = wavBlob(out.pieces, out.rate);
  if (lastUrl) URL.revokeObjectURL(lastUrl);
  lastUrl = URL.createObjectURL(blob);
  els.player.src = lastUrl;
  els.download.href = lastUrl;
  const voice = config.voices.find((v) => v.id === selectedVoice());
  els.download.download = `zen-${voice?.id || "voice"}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.wav`;
  const secs = out.pieces.reduce((n, p) => n + p.length, 0) / out.rate;
  els.meta.textContent = `${voice?.name} · ${Number(els.speed.value).toFixed(2)}× · ${secs.toFixed(1)} s`;
  els.result.hidden = false;
  setStatus(out.cached ? "Done (ready instantly, made before)." : `Done in ${(out.ms / 1000).toFixed(1)} s.`);
}

async function preview(voice, button) {
  if (current?.button === button) return stopAll();
  if (current) return;
  els.player.pause();
  resetPlayButtons();
  button.innerHTML = STOP_ICON;
  button.setAttribute("aria-label", `Stop preview of ${voice.name}`);
  const out = await speak({ text: PREVIEW[voice.gender] || PREVIEW.Female, voice: voice.id, speed: Number(els.speed.value), button });
  button.setAttribute("aria-label", `Preview ${voice.name}`);
  if (out) setStatus(`Previewing ${voice.name}.`);
}

els.text.addEventListener("input", updateCount);
els.text.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); generate(); } });
els.speed.addEventListener("input", () => { showSpeed(); store.set("speed", els.speed.value); });
els.speedReset.addEventListener("click", () => { els.speed.value = "1"; showSpeed(); store.set("speed", "1"); });
els.go.addEventListener("click", generate);
els.stop.addEventListener("click", stopAll);

init();
