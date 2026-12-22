# Zen Voice engine

Self-hosted text to speech for Tylo One. Hinglish and Indian English, two voices (Aditi, female;
Arjun, male), speed control, no paid APIs, runs on CPU.

People use it from the **Zen Voice** page inside Tylo One (`/zen-voice`). That page talks to the Tylo One API
(`/api/v1/zen-voice`), which checks the Tylo One login and then calls this engine on `127.0.0.1:5055`.
The engine has no page of its own and must not be reachable from the internet.

| Piece | What it uses | Licence |
|---|---|---|
| Voice model | [Indic Tiny TTS, Hindi](https://huggingface.co/sulabhkatiyar/indic-tiny-tts-hindi) (ONNX, 22.5 M parameters), trained on AI4Bharat Rasa. Speakers `hi_F` (Aditi) and `hi_M` (Arjun) | CC-BY-4.0: keep the credit line on the Tylo One page |
| Inference | onnxruntime-node, CPU only | MIT |
| English pronunciation | eSpeak-NG (en-us) compiled to WebAssembly, mapped to Devanagari with Indian English sounds | GPL-3.0 (fine for running on your own server) |
| Server | Node.js `http`, no framework | — |

## How it works

1. **Text clean-up**: ₹ and Rs. amounts, Indian number grouping (2,50,000 → "दो लाख पचास हज़ार"), %, Dr./Mr., links, emoji.
2. **Hinglish detection**: each Roman-script word is checked against `data/hinglish.json`. Hindi words
   (`kal`, `hai`, `karna`, `baje`…) become Devanagari. Words that are both (`main`, `the`, `to`…) follow the words around them.
   Devanagari input works directly.
3. **English words** are spelled in Devanagari the way Indian speakers say them (`schedule` → शेड्यूल, `water` → वॉटर,
   `data` → डेटा). Acronyms are spelled out letter by letter.
4. **Numbers** take the language of the word after them: "11:30 baje" → साढ़े ग्यारह बजे, "11:30 meeting" → "eleven thirty".
5. **Speech**: the Hindi model reads the whole sentence (one sentence per chunk, long ones split at commas),
   with natural pauses after `।`, `?`, `!`, commas and paragraphs.
6. **One job at a time**: the model runs in one separate engine process, so only one speech job runs, the
   server stays responsive meanwhile, and an engine crash can't take anything else down. Up to `ZEN_MAX_QUEUE` others wait;
   beyond that people see "busy". Each person can have only one job at once. Leaving the page cancels the job.
7. **Streaming**: the page starts playing after the first sentence and plays the rest as it is made.
   When finished it can be replayed or downloaded as WAV.
8. **Cache**: finished audio is kept on disk (`data/cache`, capped at `ZEN_CACHE_MB`, oldest-used removed first).
   The same text, voice and speed come back instantly without using the CPU.
9. **Idle unload**: after `ZEN_IDLE_MINUTES` with no requests the engine process exits and the OS gets its RAM back.
   The next request loads it again (about 1 s; the page shows "Waking Zen Voice up").

## How light is it

Measured on the test laptop (Intel i3-8130U, 2 cores):

| | |
|---|---|
| Model files | ~91 MB download (87 MB on disk) |
| RAM, idle after unload | ~50 MB |
| RAM, engine while speaking | ~180–260 MB |
| Model load | ~1 s |
| Speed | ~9–11× faster than real time (12 s of audio in ~1.1 s); first audio in well under a second |
| Install (`node_modules` after `npm run prune`) | ~72 MB on Linux x64 |

`ZEN_LOW_MEMORY=1` turns off onnxruntime's memory arena (less RAM, a bit slower). `npm run bench` measures your VPS
(`npm run bench -- off` for low-memory mode).

## Run locally

```bash
npm ci && npm run prune  # prune drops onnxruntime builds for other systems (~250 MB)
npm run models          # downloads the model (~91 MB) and checks every file's checksum
npm start               # http://127.0.0.1:5055 (API only)
npm run say -- "Kal ki meeting 11:30 baje hai." aditi 1 test.wav   # command-line test, prints the text it reads
npm test
```

## Deploy on the VPS (systemd)

Needs Node 18+ (20+ recommended) on Linux x64 or arm64 (Debian/Ubuntu; not Alpine).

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

No Nginx change is needed: the Tylo One API on the same VPS reaches the engine at `http://127.0.0.1:5055`.
If the engine runs elsewhere, set `ZEN_VOICE_URL` in the Tylo One API `.env`.

Docker instead: see the top of `Dockerfile`.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `5055`, `127.0.0.1` | Where the engine listens. Keep it on 127.0.0.1. |
| `ZEN_LOW_MEMORY` | `0` | `1` uses less RAM while speaking, a bit slower. |
| `ZEN_IDLE_MINUTES` | `30` | Unload the model after this many quiet minutes. `0` = keep it loaded. |
| `ZEN_THREADS` | auto | CPU threads for the one running job. |
| `ZEN_MAX_QUEUE` | `3` | How many requests may wait while one is being made. `0` = no waiting, busy straight away. |
| `ZEN_MAX_CHARS` | `3000` | Longest text accepted. |
| `ZEN_RATE_PER_MIN` | `12` | Requests per person per minute. |
| `ZEN_CACHE_MB` | `200` | Disk space for cached audio. `0` turns the cache off. |
| `ZEN_TOKEN` | empty | Optional extra lock: the engine then needs this key. Put the same value in `ZEN_VOICE_KEY` in the Tylo One API `.env`. |
| `ORT_DISABLE_TELEMETRY` | `1` | onnxruntime's usage telemetry to Microsoft is off. Nothing leaves the server. |
| `ZEN_TRUST_PROXY` | `1` | Read who is asking from `X-Forwarded-For` (the Tylo One API sends `user:<id>`, so limits are per user). |

## API (internal)

Speech endpoints take JSON `{ "text": "...", "voice": "aditi|arjun", "speed": 1.0 }` (speed 0.5–2.0;
the old ids `meera` and `kabir` still work). Add `"store": false` for private text (the Zen assistant sends it for
answers): that audio is never read from or saved to the cache. Add `Authorization: Bearer <ZEN_TOKEN>` if a key is set.

- `POST /api/tts/stream` → framed stream used by the Tylo One page: 1-byte type, 4-byte little-endian length, payload.
  Types: `Q` queue position, `A` 16-bit PCM audio, `D` done, `E` error.
- `POST /api/tts` → `audio/wav`
- `POST /v1/audio/speech` → `audio/wav`. Same, OpenAI-style: `input` instead of `text`.
- `GET /api/voices`
- `GET /api/health` → `{ loaded, busy, queued, ram_mb: { server, engine }, cache_mb }`

## Improving pronunciation

- A Hinglish word read in English? Add it to `words` in `data/hinglish.json` (Roman → Devanagari).
- An English word, name or brand said wrong? Add it to `custom`, written how it should sound in Devanagari
  (e.g. `"whatsapp": "वॉट्सऐप"`, `"tylo": "टायलो"`). Use ॉ for the "o" in "hot" and "what".
- Restart the service after editing. `npm run say -- "your sentence"` shows exactly what the model reads.
