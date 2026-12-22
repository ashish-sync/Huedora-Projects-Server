# Zen Voice

Self-hosted text to speech for **tylo.systems/zen**. Hinglish and Indian English, four voices
(2 female, 2 male), speed control, no paid APIs, runs on CPU.

| Piece | What it uses | Licence |
|---|---|---|
| Voice model | [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (ONNX), Hindi voices `hf_alpha`, `hf_beta`, `hm_omega`, `hm_psi` | Apache-2.0 |
| Inference | onnxruntime-node, CPU only | MIT |
| Pronunciation | eSpeak-NG compiled to WebAssembly (in-process, no system install) | GPL-3.0 (fine for running on your own server) |
| Server | Node.js `http`, no framework | — |
| Page | One static HTML page, plain JS, no build step | — |

## How it works

1. **Text clean-up**: ₹ and Rs. amounts, Indian number grouping (2,50,000 → "two lakh fifty thousand"), %, Dr./Mr., links, emoji.
2. **Hinglish detection**: each Roman-script word is checked against `data/hinglish.json`. Hindi words
   (`kal`, `hai`, `karna`, `baje`…) become Devanagari and get Hindi pronunciation. Everything else is English.
   Words that are both (`main`, `the`, `to`, `is`…) follow the words around them. Devanagari input works directly.
3. **Indian English accent**: English sounds are mapped to how most Indian speakers say them (retroflex t/d, tapped r, ʋ for v/w).
4. **Speech**: Kokoro makes 24 kHz audio, a few sentences at a time.
5. **One job at a time**: the model runs in one separate engine process, so only one speech job runs, the
   web server stays responsive meanwhile, and an engine crash can't take the site down. Up to `ZEN_MAX_QUEUE` others wait; beyond that visitors see "busy".
   Each visitor can have only one job at once. Closing the tab cancels the job.
6. **Streaming**: the page starts playing after the first sentence and plays the rest as it is made.
   When finished you can replay or download the WAV.
7. **Cache**: finished audio is kept on disk (`data/cache`, capped at `ZEN_CACHE_MB`, oldest-used removed first). The same text, voice and speed come back instantly without using the CPU.
8. **Idle unload**: after `ZEN_IDLE_MINUTES` with no requests the engine process exits and the OS gets all its RAM back. The next request loads it again (2–6 s; the page shows "Waking Zen up").

## How light is it

Measured on the test laptop (Intel i3-8130U, 2 cores):

| | Full model (`fp32`, default) | Small model (`q8`) |
|---|---|---|
| Model file | 326 MB | 92 MB |
| RAM, idle after unload | ~50 MB | ~50 MB |
| RAM, loaded (server + engine) | ~480 MB | ~270 MB |
| RAM, while speaking (stays flat) | ~640 MB, or ~430 MB with `ZEN_LOW_MEMORY=1` | ~440 MB, or ~220 MB with `ZEN_LOW_MEMORY=1` |
| Speed | ~1.0× real time | ~1.1× real time |
| Speed with `ZEN_LOW_MEMORY=1` | ~0.8× | ~0.8× |
| Install (`node_modules` after `npm run prune`) | ~72 MB on Linux x64 | same |
| Page download | ~7 KB compressed | same |

The small model sounds measurably different from the full one, so listen before switching.
Low-memory mode turns off onnxruntime's memory arena: ~200 MB less RAM, ~20–35% slower.
`npm run bench -- fp32` (or `q8`, add `off` for low-memory) measures your VPS.

## Run locally

```bash
npm ci && npm run prune  # prune drops onnxruntime builds for other systems (~250 MB)
npm run models          # downloads ~330 MB (fp32). Smaller: npm run models -- q8  (~92 MB)
npm start               # http://127.0.0.1:5055
npm run say -- "Kal ki meeting 11 baje hai." arjun 1.1 test.wav   # command-line test, prints phonemes
npm test
```

## Deploy on the VPS (systemd + Nginx)

Needs Node 20+ on Linux x64 or arm64 (Debian/Ubuntu; not Alpine). RAM: see "How light is it" above.

```bash
sudo useradd --system --home /opt/zen-tts zen
sudo mkdir -p /opt/zen-tts && sudo chown zen:zen /opt/zen-tts
# copy the zen-tts/ folder of the Huedora-Projects-Server repo to /opt/zen-tts (without node_modules and models), then:
cd /opt/zen-tts
sudo -u zen ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev
sudo -u zen npm run prune
sudo -u zen npm run models
sudo cp deploy/zen-tts.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now zen-tts
curl -s http://127.0.0.1:5055/api/health
```

Then add `deploy/nginx-zen.conf` to the tylo.systems server block, `sudo nginx -t && sudo systemctl reload nginx`,
and open https://tylo.systems/zen/.

Docker instead: see the top of `Dockerfile`.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `5055`, `127.0.0.1` | Where the server listens. Keep it on 127.0.0.1 behind Nginx. |
| `ZEN_MODEL` | `fp32` | `fp32` (best quality) or `q8` (smaller, less RAM). Download it first with `npm run models -- <variant>`. |
| `ZEN_LOW_MEMORY` | `0` | `1` saves ~200 MB RAM while speaking, ~20–35% slower. |
| `ZEN_IDLE_MINUTES` | `30` | Unload the model after this many quiet minutes. `0` = keep it loaded. |
| `ZEN_THREADS` | auto | CPU threads for the one running job. Auto measured fastest. |
| `ZEN_MAX_QUEUE` | `3` | How many requests may wait while one is being made. `0` = no waiting, busy straight away. |
| `ZEN_MAX_CHARS` | `3000` | Longest text accepted. |
| `ZEN_RATE_PER_MIN` | `12` | Requests per visitor per minute. |
| `ZEN_CACHE_MB` | `200` | Disk space for cached audio. `0` turns the cache off. |
| `ZEN_TOKEN` | empty | If set, making audio needs this access key. The page asks for it once per device. |
| `ORT_DISABLE_TELEMETRY` | `1` | onnxruntime's usage telemetry to Microsoft is off by default. Nothing leaves the server. |
| `ZEN_TRUST_PROXY` | `1` | Read the visitor IP from Nginx's `X-Forwarded-For`. Set `0` if exposed directly. |

## API

All speech endpoints take JSON `{ "text": "...", "voice": "aditi|meera|arjun|kabir", "speed": 1.0 }`
(speed 0.5–2.0). Add `Authorization: Bearer <ZEN_TOKEN>` if a key is set.

- `POST /api/tts` → `audio/wav`
- `POST /v1/audio/speech` → `audio/wav`. Same as above but OpenAI-style: `input` instead of `text`.
- `POST /api/tts/stream` → framed stream used by the page (see `src/server.js`)
- `GET /api/voices`
- `GET /api/health` → `{ loaded, busy, queued, ram_mb: { server, engine }, cache_mb }`

## Improving pronunciation

- A Hinglish word read in English? Add it to `words` in `data/hinglish.json` (Roman → Devanagari).
- A name or brand said wrong? Add it to `custom`, written how it should sound in Devanagari (e.g. `"tylo": "टायलो"`).
- Restart the service after editing. `npm run say -- "your sentence"` shows the phonemes so you can check.

## Speed

On the test laptop the full model runs at about real time, so 10 s of audio takes about 10 s.
Streaming hides most of that: playback starts after the first sentence. A current 4-vCPU VPS should be faster. Check yours with `npm run bench`.
