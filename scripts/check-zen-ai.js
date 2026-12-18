/**
 * Live check for Zen's AI provider. Run from the server folder:
 *   node scripts/check-zen-ai.js
 * Reads GEMINI_API_KEY / OPENAI_API_KEY from .env (never prints them), lists the Gemini
 * models this key can stream from, then asks Zen one real question.
 */
import { env } from '../src/config/env.js';
import { streamZenReply, zenModel, zenProvider } from '../src/modules/zen/zen.service.js';

const provider = zenProvider();
if (!provider) {
  console.log('No Zen AI key found. Add GEMINI_API_KEY to Tylo One - Server/.env and run again.');
  process.exit(1);
}
console.log(`Provider: ${provider}  Model: ${zenModel()}`);

if (provider === 'gemini') {
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
    headers: { 'x-goog-api-key': env.geminiApiKey },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.log(`Gemini rejected the key (HTTP ${res.status}): ${json?.error?.message || 'no detail'}`);
    process.exit(1);
  }
  const streamable = (json.models || [])
    // The list names generateContent; models that support it also stream (streamGenerateContent)
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''));
  const flash = streamable.filter((n) => /flash/i.test(n));
  console.log(`Models this key can stream (${streamable.length}); Flash ones: ${flash.join(', ') || 'none'}`);
  if (!streamable.includes(zenModel())) {
    console.log(`WARNING: "${zenModel()}" is not in this key's model list. Set GEMINI_MODEL to one of the above.`);
    process.exit(1);
  }
}

const started = Date.now();
let firstTokenMs = null;
const reply = await streamZenReply({
  messages: [{ role: 'user', content: 'In two sentences, how do I find pending camp approvals?' }],
  context: { module: 'Camp One', pageId: 'camp-ops' },
  onDelta: () => {
    if (firstTokenMs == null) firstTokenMs = Date.now() - started;
  },
});
console.log(`\nZen answered in ${Date.now() - started} ms (first text after ${firstTokenMs} ms):\n`);
console.log(reply.text);
console.log(`\nTokens: ${JSON.stringify(reply.usage)}`);
