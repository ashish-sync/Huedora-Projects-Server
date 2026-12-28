import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/helpers.js';
import { buildZenSystemPrompt } from './zen.prompt.js';
import { isFollowUp } from './skills/askShared.js';

export const ZEN_MAX_MESSAGE_CHARS = 2000;
export const ZEN_MAX_HISTORY_MESSAGES = 12;
export const ZEN_MAX_TOTAL_CHARS = 12000;
export const ZEN_MAX_OUTPUT_TOKENS = 600;
export const ZEN_GEMINI_MAX_OUTPUT_TOKENS = 2048;
/** Lite models don't reason first, so a tight cap is safe and bounds credit use per answer. */
export const ZEN_GEMINI_LITE_MAX_OUTPUT_TOKENS = 512;
/** Only the most recent turns are sent to the AI (five exchanges plus the new question). */
export const ZEN_CONTEXT_MESSAGES = 11;
/** The last exchange goes in full; older turns are cut to this, enough to know what they were about. */
export const ZEN_OLDER_TURN_CHARS = 400;
/** Give up if the model hasn't started answering by then (Google sends nothing until the first word). */
export const ZEN_FIRST_TOKEN_TIMEOUT_MS = 15000;
/** Hard ceiling for one whole answer, however steadily it streams. */
export const ZEN_TOTAL_TIMEOUT_MS = 45000;

/** Planning takes 1 to 2 seconds; past this the model is stuck, so the second model is tried once. */
export const ZEN_PLAN_TIMEOUT_MS = 6000;

/** Fastest model in benchmarks with this key (about 0.8 s to the first word, no reasoning tokens). */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.1-flash-lite';

export function geminiMaxOutputTokens(model) {
  return /lite/i.test(String(model || '')) ? ZEN_GEMINI_LITE_MAX_OUTPUT_TOKENS : ZEN_GEMINI_MAX_OUTPUT_TOKENS;
}
export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

/**
 * Which AI provider powers Zen: ZEN_PROVIDER=gemini|openai, or automatic
 * (Gemini when GEMINI_API_KEY is set, otherwise OpenAI). Returns null when no key is set.
 * @returns {'gemini' | 'openai' | null}
 */
export function zenProvider() {
  const wanted = String(env.zenProvider || '').toLowerCase();
  if (wanted === 'gemini') return env.geminiApiKey ? 'gemini' : null;
  if (wanted === 'openai') return env.openaiApiKey ? 'openai' : null;
  if (env.geminiApiKey) return 'gemini';
  if (env.openaiApiKey) return 'openai';
  return null;
}

export function isZenAiEnabled() {
  return env.zenAiEnabled !== false && zenProvider() !== null;
}

export function zenModel() {
  if (env.zenModel) return env.zenModel;
  return zenProvider() === 'gemini'
    ? env.geminiModel || DEFAULT_GEMINI_MODEL
    : env.openaiModel || DEFAULT_OPENAI_MODEL;
}

/** A second fast model, tried once when the first is busy (ZEN_FALLBACK_MODEL; "none" turns it off). */
export const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite';

export function zenFallbackModel(primary = zenModel()) {
  const set = String(process.env.ZEN_FALLBACK_MODEL || '').trim();
  if (set.toLowerCase() === 'none') return null;
  const fallback = set || (zenProvider() === 'gemini' ? DEFAULT_GEMINI_FALLBACK_MODEL : null);
  return fallback && fallback !== primary ? fallback : null;
}

/** Busy, overloaded or briefly down: worth one more try on another model. */
const BUSY_STATUS = new Set([429, 500, 502, 503, 504]);

/** Model that plans lookups for harder questions (ZEN_PLANNER_MODEL, else the same model as answers). */
export function zenPlannerModel() {
  return env.zenPlannerModel || zenModel();
}

const messageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(ZEN_MAX_MESSAGE_CHARS),
});

const requestSchema = z.object({
  messages: z.array(messageSchema).min(1).max(ZEN_MAX_HISTORY_MESSAGES),
  context: z
    .object({
      module: z.string().trim().max(60).optional().default('Workspace'),
      pageId: z.string().trim().max(200).optional().default(''),
    })
    .optional()
    .default({}),
});

/**
 * Validate and normalise a chat request body. Throws AppError(400) on bad input.
 * @returns {{ messages: {role: 'user'|'assistant', content: string}[], context: {module: string, pageId: string} }}
 */
export function parseZenChatRequest(body) {
  const parsed = requestSchema.safeParse(body ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new AppError(
      `Invalid Zen request: ${first?.path?.join('.') || 'body'} ${first?.message || ''}`.trim(),
      400,
      'ZEN_BAD_REQUEST',
    );
  }
  const { messages, context } = parsed.data;
  if (messages[messages.length - 1].role !== 'user') {
    throw new AppError('Invalid Zen request: the last message must be from the user', 400, 'ZEN_BAD_REQUEST');
  }
  const total = messages.reduce((sum, m) => sum + m.content.length, 0);
  if (total > ZEN_MAX_TOTAL_CHARS) {
    throw new AppError('Zen conversation is too long. Start a new chat.', 400, 'ZEN_TOO_LONG');
  }
  return { messages, context };
}

/**
 * Mask common Indian personal identifiers before text leaves our server.
 * Deliberately conservative: emails, phone numbers, Aadhaar, PAN.
 */
export function redactPii(text = '') {
  return String(text || '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g, '[aadhaar]')
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, '[pan]')
    .replace(/(?:\+91[\s-]?|\b0)?\b[6-9]\d{4}[\s-]?\d{5}\b/g, '[phone]');
}

/** Replace record-id-like path segments so the model sees the screen, not the record. */
export function describePage(pageId = '') {
  return String(pageId || '')
    .split(':')
    .filter(Boolean)
    .map((seg) => (/\d/.test(seg) && seg.length >= 6 ? ':id' : seg))
    .join('/')
    .slice(0, 120);
}

/** Older turns cost input tokens on every question; keep only the recent ones. */
export function recentMessages(messages) {
  return messages
    .slice(-ZEN_CONTEXT_MESSAGES)
    .map((m, i, all) => ({ ...m, content: shortenOlder(m.content, i, all.length) }));
}

/** Text of turn `index` of `count`, cut when it is not part of the last exchange. */
export function shortenOlder(text, index, count) {
  if (index >= count - 3 || text.length <= ZEN_OLDER_TURN_CHARS) return text;
  // Never leave half a stand-in such as "[Client"
  return `${text.slice(0, ZEN_OLDER_TURN_CHARS).replace(/\[[^\]]*$/, '').trimEnd()}…`;
}

/** The latest question, for picking guides (names are already stand-ins). */
const lastQuestion = (messages) => messages.filter((m) => m.role === 'user').at(-1)?.content || '';

/** "How do I do that?" says nothing on its own: the question before it, or '' when the last one stands alone. */
export function questionBefore(messages) {
  const asked = messages.filter((m) => m.role === 'user').map((m) => m.content);
  return asked.length > 1 && isFollowUp(asked.at(-1)) ? asked.at(-2) : '';
}

/** The staff prompt, or a caller's own (the help-only Zen on outside pages has its own). */
function systemPromptFor({ messages, context, liveData = '', systemPrompt }) {
  if (typeof systemPrompt === 'function') return systemPrompt(redactPii([questionBefore(messages), lastQuestion(messages)].filter(Boolean).join(' ')));
  return buildZenSystemPrompt({
    module: context?.module || 'Workspace',
    page: describePage(context?.pageId),
    liveData,
    question: redactPii(lastQuestion(messages)),
    earlier: redactPii(questionBefore(messages)),
  });
}

export function buildOpenAiMessages({ messages, context, liveData = '', systemPrompt }) {
  return [
    {
      role: 'system',
      content: systemPromptFor({ messages, context, liveData, systemPrompt }),
    },
    ...recentMessages(messages).map((m) => ({ role: m.role, content: redactPii(m.content) })),
  ];
}

/**
 * Gemini request body: system prompt goes in systemInstruction, assistant turns use
 * role "model", and the conversation must start with a user turn.
 */
export function buildGeminiRequest({ messages, context, liveData = '', systemPrompt }, model = zenModel()) {
  const turns = recentMessages(messages).map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: redactPii(m.content) }],
  }));
  while (turns.length && turns[0].role !== 'user') turns.shift();
  return {
    systemInstruction: {
      parts: [
        {
          text: systemPromptFor({ messages, context, liveData, systemPrompt }),
        },
      ],
    },
    contents: turns,
    generationConfig: {
      temperature: 0.3,
      // Lite models get a tight cap; reasoning models need headroom because thoughts count too
      maxOutputTokens: geminiMaxOutputTokens(model),
    },
  };
}

/** Provider-specific request + how to read each streamed SSE event. */
function providerCall(provider, model, { messages, context, liveData, systemPrompt }) {
  if (provider === 'gemini') {
    return {
      label: 'Gemini',
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      // Key in a header, never the URL, so it can't end up in request logs
      headers: { 'x-goog-api-key': env.geminiApiKey, 'Content-Type': 'application/json' },
      body: buildGeminiRequest({ messages, context, liveData, systemPrompt }, model),
      readEvent: (event) => ({
        piece: (event?.candidates?.[0]?.content?.parts || [])
          .map((p) => (typeof p?.text === 'string' && !p.thought ? p.text : ''))
          .join(''),
        usage: event?.usageMetadata
          ? {
              prompt_tokens: event.usageMetadata.promptTokenCount ?? null,
              completion_tokens: event.usageMetadata.candidatesTokenCount ?? null,
              total_tokens: event.usageMetadata.totalTokenCount ?? null,
            }
          : null,
        blocked: event?.promptFeedback?.blockReason || null,
      }),
    };
  }
  return {
    label: 'OpenAI',
    url: 'https://api.openai.com/v1/chat/completions',
    headers: { Authorization: `Bearer ${env.openaiApiKey}`, 'Content-Type': 'application/json' },
    body: {
      model,
      temperature: 0.3,
      max_tokens: ZEN_MAX_OUTPUT_TOKENS,
      stream: true,
      stream_options: { include_usage: true },
      messages: buildOpenAiMessages({ messages, context, liveData, systemPrompt }),
    },
    readEvent: (event) => ({
      piece: event?.choices?.[0]?.delta?.content || '',
      usage: event?.usage || null,
      blocked: null,
    }),
  };
}

/**
 * One short JSON answer from the AI (used to plan which lookups a question needs).
 * oneTry: do not ask a second model. maxTokens: longest reply allowed.
 * Resolves with { data, usage }; throws AppError on any problem so the caller can fall back.
 */
export async function requestZenJson(options) {
  const model = zenPlannerModel();
  try {
    return await requestJsonOnce({ ...options, model });
  } catch (err) {
    // Busy or out of requests for the moment: try once more on another model
    if (options.oneTry || !err?.retryable || options.signal?.aborted) throw err;
    const next = model !== zenModel() ? zenModel() : zenFallbackModel(model);
    if (!next) throw err;
    return requestJsonOnce({ ...options, model: next });
  }
}

async function requestJsonOnce({ system, prompt, schema, signal, model, maxTokens, fetchImpl = globalThis.fetch }) {
  const provider = zenProvider();
  const gemini = provider === 'gemini';
  const timeout = AbortSignal.timeout(ZEN_PLAN_TIMEOUT_MS);
  const response = await fetchPlan(fetchImpl, 
    gemini
      ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
      : 'https://api.openai.com/v1/chat/completions',
    {
      method: 'POST',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        'Content-Type': 'application/json',
        ...(gemini ? { 'x-goog-api-key': env.geminiApiKey } : { Authorization: `Bearer ${env.openaiApiKey}` }),
      },
      body: JSON.stringify(
        gemini
          ? {
              systemInstruction: { parts: [{ text: system }] },
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0,
                maxOutputTokens: maxTokens || ZEN_GEMINI_MAX_OUTPUT_TOKENS,
                responseMimeType: 'application/json',
                responseSchema: schema,
              },
            }
          : {
              model,
              temperature: 0,
              max_tokens: maxTokens || 1000,
              response_format: { type: 'json_object' },
              messages: [
                { role: 'system', content: `${system}\n\nReply with one JSON object matching this schema:\n${JSON.stringify(schema)}` },
                { role: 'user', content: prompt },
              ],
            },
      ),
    },
  );
  const json = await response.json().catch(() => null);
  if (!response.ok) {
    console.warn(`[zen] planning failed: ${response.status} (model ${model}): ${json?.error?.message || ''}`);
    const error = new AppError('Zen could not plan this answer.', 502, 'AI_PROVIDER_ERROR');
    error.retryable = response.status === 429 || response.status >= 500;
    throw error;
  }
  const text = gemini
    ? (json?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('')
    : json?.choices?.[0]?.message?.content || '';
  const usage = gemini ? json?.usageMetadata?.totalTokenCount : json?.usage?.total_tokens;
  try {
    return { data: JSON.parse(text), usage: usage || 0 };
  } catch {
    throw new AppError('Zen could not plan this answer.', 502, 'AI_BAD_PLAN');
  }
}

/** A dropped or stuck connection is worth one more try; the user pressing Stop is not. */
async function fetchPlan(fetchImpl, url, init) {
  try {
    return await fetchImpl(url, init);
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    const error = new AppError('Zen could not plan this answer.', 502, 'AI_REQUEST_FAILED');
    error.retryable = true;
    throw error;
  }
}

/**
 * Stream a reply from the configured provider (Gemini or OpenAI).
 * Calls onDelta(textPiece) for each streamed piece and resolves with the full text.
 * The inactivity timer resets on every chunk, so long answers aren't cut off.
 */
export async function streamZenReply({
  messages,
  context,
  liveData = '',
  systemPrompt,
  signal,
  onDelta,
  fetchImpl = globalThis.fetch,
}) {
  if (!isZenAiEnabled()) {
    throw new AppError('Zen AI is not configured on this server', 503, 'AI_NOT_CONFIGURED');
  }

  const provider = zenProvider();
  let model = zenModel();
  let call = providerCall(provider, model, { messages, context, liveData, systemPrompt });

  let text = '';
  let usage = null;
  let blocked = null;

  const controller = new AbortController();
  // Gap allowed between chunks once text flows; before the first word a tighter limit applies,
  // and the whole answer has a hard ceiling, so a stuck model can never hold a request for minutes.
  const idleMs = env.zenTimeoutMs || env.openaiTimeoutMs || 25000;
  const firstTokenMs = Math.min(idleMs, ZEN_FIRST_TOKEN_TIMEOUT_MS);
  let timedOut = false;
  let timer = null;
  const expire = () => {
    timedOut = true;
    controller.abort();
  };
  const armTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(expire, text ? idleMs : firstTokenMs);
  };
  const totalTimer = setTimeout(expire, Math.max(ZEN_TOTAL_TIMEOUT_MS, idleMs));
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onOuterAbort, { once: true });

  try {
    armTimer();
    let response;
    try {
      response = await fetchImpl(call.url, {
        method: 'POST',
        headers: call.headers,
        signal: controller.signal,
        body: JSON.stringify(call.body),
      });
    } catch (err) {
      throw mapAbortOrNetwork(err, { timedOut, signal });
    }

    // Busy before the first word: one more try on the second model, within the same time limits
    const fallback = !response.ok && BUSY_STATUS.has(response.status) ? zenFallbackModel(model) : null;
    if (fallback && !controller.signal.aborted) {
      console.warn(`[zen] ${call.label} busy (${response.status}, model ${model}); trying ${fallback}`);
      await response.body?.cancel?.().catch(() => {});
      model = fallback;
      call = providerCall(provider, model, { messages, context, liveData, systemPrompt });
      try {
        response = await fetchImpl(call.url, {
          method: 'POST',
          headers: call.headers,
          signal: controller.signal,
          body: JSON.stringify(call.body),
        });
      } catch (err) {
        throw mapAbortOrNetwork(err, { timedOut, signal });
      }
    }

    if (!response.ok) {
      let detail = '';
      try {
        const json = await response.json();
        detail = json?.error?.message || '';
      } catch {
        /* ignore */
      }
      if (response.status === 429) {
        throw new AppError('Zen is busy right now. Wait a minute and try again.', 429, 'AI_RATE_LIMITED');
      }
      console.warn(`[zen] ${call.label} error ${response.status} (model ${model}): ${detail}`);
      throw new AppError('Zen could not get an answer right now. Please try again.', 502, 'AI_PROVIDER_ERROR');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (err) {
        throw mapAbortOrNetwork(err, { timedOut, signal });
      }
      if (chunk.done) break;
      armTimer();
      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let event;
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }
        const read = call.readEvent(event);
        if (read.usage) usage = read.usage;
        if (read.blocked) blocked = read.blocked;
        if (read.piece) {
          text += read.piece;
          onDelta?.(read.piece);
        }
      }
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(totalTimer);
    signal?.removeEventListener?.('abort', onOuterAbort);
  }

  if (!text.trim()) {
    if (blocked) {
      throw new AppError('Zen can’t answer that. Try rephrasing your question.', 422, 'AI_BLOCKED');
    }
    throw new AppError('Zen returned an empty answer. Please try again.', 502, 'AI_EMPTY_RESPONSE');
  }
  return { text, model, provider, usage };
}

function mapAbortOrNetwork(err, { timedOut, signal }) {
  if (err instanceof AppError) return err;
  if (timedOut) return new AppError('Zen took too long to answer. Please try again.', 504, 'AI_TIMEOUT');
  if (signal?.aborted || err?.name === 'AbortError') {
    const abort = new AppError('Zen request cancelled', 499, 'ZEN_CANCELLED');
    abort.cancelled = true;
    return abort;
  }
  console.warn(`[zen] OpenAI request failed: ${err?.message || err}`);
  return new AppError('Zen could not reach the AI service. Please try again.', 502, 'AI_REQUEST_FAILED');
}
