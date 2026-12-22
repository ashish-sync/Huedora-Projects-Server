/**
 * Stand-ins for names. Before any text goes to the AI, names of clients, people and vendors become
 * "[Client 1]", "[Person 1]" or "[Name 1]"; the real names are put back on our server, so the AI
 * never learns who is being discussed. Phone numbers, emails, Aadhaar and PAN are removed outright
 * (redactPii) and never put back.
 *
 * A name is recognised when it is in TYLO ONE's own records (full name, or a distinctive part of it,
 * in any letter case), or when it simply looks like one (two or more capitalised words).
 * Masking an ordinary word by mistake does no harm: it is put back like any other.
 */
import { redactPii } from './zen.service.js';
import { ZEN_MODULE_GUIDANCE } from './zen.prompt.js';
import { ZEN_GUIDES } from './zen.knowledge.js';
import { GENERIC_WORDS, coreCompanyName } from './skills/askShared.js';
import { zenLoaders } from './skills/readOnlyData.js';

const INDEX_TTL_MS = 10 * 60 * 1000;
const MAX_NAME_WORDS = 6;
const WORD_RE = /[\p{L}\p{M}][\p{L}\p{M}\p{N}'’&.-]*|\p{N}+/gu;

const COMMON =
  'about above after again against ago all also am among and any are around as ask at average away back bad based be because been before being below best better between big both bring but by ' +
  'can check come compare compared comparison could create current day days decrease did difference do does doing done down during each early either else end even ever every few find first five for found four free from full further ' +
  'get give go going good great had has have he hello help her here hey hi high highest him his hope how however if improve in increase into is it its just keep kind know large last late later latest least less let like list little live long look low lowest lot made main make many may maybe me mean might mine more most much must my ' +
  'name names near need never new next nice no none nor not nothing nobody anything anyone anybody everyone everybody whoever number of off often ok okay old on once one only open or order other others our out over own part per percent percentage percentages performance performing person place plan please point possible previous problem put question quick ratio reason recent remaining report rest result results right rose same say see send sent set share she should show since six small so some someone something soon still such sure take tell ten than thank thanks that the their them then there these they thing things think this those three time times to together too top total totals towards trend trends try two under until up update upon us use used using very via vs versus want was way we week weeks well went were what whatever when where which while who whole whom whose why will wise with within without work worst would year years yes yet you your zero ' +
  'january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec monday tuesday wednesday thursday friday saturday sunday ' +
  'care health healthcare medical medicine clinic clinics hospital hospitals pharma pharmaceutical pharmaceuticals laboratories labs life science sciences india indian global international national general solutions services industries enterprises group limited ltd private pvt llp inc ' +
  'mr mrs ms dr miss nurse technician manager kumar kumari devi singh test demo user admin unknown self na nil';

/** Words that are never names by themselves, including everything Zen says about the app. */
const ORDINARY = new Set([
  ...GENERIC_WORDS,
  ...COMMON.split(/\s+/),
  ...(Object.entries(ZEN_MODULE_GUIDANCE).flat().join(' ').toLowerCase().match(/[a-z]+/g) || []),
  ...(ZEN_GUIDES.map((g) => `${g.title} ${g.text}`).join(' ').toLowerCase().match(/[a-z]+/g) || []),
]);

const norm = (s) =>
  String(s || '').toLowerCase().replace(/[’']s$/, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

/** @param {{ clients: string[], people: string[], places: string[] }} names */
export function buildNameIndex({ clients = [], people = [], places = [] } = {}) {
  const places_ = new Set(places.map(norm).filter(Boolean));
  const ordinary = (w) => ORDINARY.has(w) || places_.has(w) || /^\d+$/.test(w);
  const phrases = new Map();
  const add = (phrase, kind) => {
    const key = norm(phrase);
    const words = key.split(' ').filter(Boolean);
    if (!words.length || words.length > MAX_NAME_WORDS || key.length < 3) return;
    if (words.every(ordinary) && words.length < 2) return;
    if (places_.has(key)) return;
    if (!phrases.has(key)) phrases.set(key, kind);
  };
  for (const name of clients) {
    add(name, 'Client');
    const core = coreCompanyName(name);
    add(core, 'Client');
    const first = norm(core).split(' ')[0];
    if (first?.length >= 4 && !ordinary(first)) add(first, 'Client'); // "Zydus" for "Zydus Healthcare"
  }
  for (const name of people) {
    add(name, 'Person');
    const words = norm(name).split(' ');
    for (const w of words) if (w.length >= 3 && !ordinary(w)) add(w, 'Person');
    if (words.length > 2) add(`${words[0]} ${words[words.length - 1]}`, 'Person');
  }
  return phrases;
}

let cached = null;
let cachedAt = 0;
/** Every name TYLO ONE knows, refreshed every few minutes. Used only to hide names, never shown. */
export async function loadNameIndex(now = Date.now()) {
  if (!cached || now - cachedAt > INDEX_TTL_MS) {
    cached = buildNameIndex(await zenLoaders.knownNames());
    cachedAt = now;
  }
  return cached;
}
export function clearNameIndex() {
  cached = null;
}

const TOKEN_RE = /\[(Client|Person|Name|Number) (\d+)\]/g;

export function createMasker(index = new Map()) {
  const byKey = new Map(); // normalised name -> token
  const byToken = new Map(); // token -> text as first seen
  const counts = {};

  function tokenFor(raw, kind) {
    const key = norm(coreCompanyName(raw)) || norm(raw);
    if (!byKey.has(key)) {
      counts[kind] = (counts[kind] || 0) + 1;
      const token = `[${kind} ${counts[kind]}]`;
      byKey.set(key, token);
      byToken.set(token, raw);
    }
    return byKey.get(key);
  }

  /** Replace known names, then anything that looks like one. Longest match wins. */
  function maskNames(text) {
    const words = [...text.matchAll(WORD_RE)].map((m) => ({ at: m.index, end: m.index + m[0].length, raw: m[0] }));
    const spans = [];
    const gap = (a, b) => text.slice(words[a].end, words[b].at);
    for (let i = 0; i < words.length; i += 1) {
      let hit = null;
      for (let n = Math.min(MAX_NAME_WORDS, words.length - i); n >= 1 && !hit; n -= 1) {
        const slice = text.slice(words[i].at, words[i + n - 1].end);
        if (/[\n[\]]/.test(slice)) continue;
        const kind = index.get(norm(slice));
        if (kind) hit = { n, kind };
      }
      if (!hit) {
        // "… for Sunrise Biotech": capitalised words in a row that aren't everyday or app words
        let n = 0;
        const isCap = (w) => /^\p{Lu}/u.test(w.raw) && !ORDINARY.has(norm(w.raw)) && !/\d/.test(w.raw);
        while (i + n < words.length && isCap(words[i + n]) && (n === 0 || /^\s+$/.test(gap(i + n - 1, i + n)))) n += 1;
        const followedByCompanyWord =
          n === 1 && words[i + 1] && /^\s+$/.test(gap(i, i + 1)) && /^(pharma\w*|healthcare|health|labs?|laborator\w+|limited|ltd|pvt|clinic|hospitals?)$/i.test(words[i + 1].raw);
        if (followedByCompanyWord) n = 2;
        // A sentence's first word is capitalised anyway: "Regarding Meridian" is not one name
        if (n === 2 && /(?:^|[.?!\n])\s*$/.test(text.slice(0, words[i].at)) && index.has(norm(words[i + 1].raw))) n = 0;
        if (n >= 2) hit = { n, kind: 'Name' };
      }
      if (!hit) continue;
      const start = words[i].at;
      let end = words[i + hit.n - 1].end;
      const possessive = text.slice(start, end).match(/['’]s$/);
      if (possessive) end -= 2;
      spans.push({ start, end, kind: hit.kind });
      i += hit.n - 1;
    }
    let out = '';
    let at = 0;
    for (const s of spans) {
      out += text.slice(at, s.start) + tokenFor(text.slice(s.start, s.end), s.kind);
      at = s.end;
    }
    return out + text.slice(at);
  }

  return {
    get size() {
      return byToken.size;
    },
    /**
     * Text that is safe to send to the AI.
     * @param {string[]} also names taken from the results themselves, in case the index lacks them
     */
    mask(text, also = []) {
      let out = redactPii(text)
        // Long digit runs (bank accounts, courier numbers) become stand-ins too
        .replace(/(?<![\p{L}\p{N}₹.,-])\d{9,18}(?![\p{L}\p{N}-])/gu, (m) => tokenFor(m, 'Number'));
      for (const name of [...new Set(also.map((n) => String(n || '').trim()))].sort((a, b) => b.length - a.length)) {
        if (name.length >= 3) out = out.split(name).join(tokenFor(name, 'Name'));
      }
      // Leave existing stand-ins alone
      return out
        .split(/(\[[A-Za-z]+(?: \d+)?\])/)
        .map((part, i) => (i % 2 ? part : maskNames(part)))
        .join('');
    },
    unmask(text) {
      return String(text || '').replace(TOKEN_RE, (token) => byToken.get(token) ?? token);
    },
  };
}

/**
 * Puts real names back while an answer streams. A stand-in split across two pieces
 * ("[Cli" + "ent 1]") is held until it is complete.
 */
export function createStreamUnmasker(masker, emit) {
  let held = '';
  return {
    push(piece) {
      held += piece;
      const open = held.lastIndexOf('[');
      const keep = open >= 0 && !held.includes(']', open) && held.length - open < 20 ? open : held.length;
      const ready = held.slice(0, keep);
      held = held.slice(keep);
      if (ready) emit(masker.unmask(ready));
    },
    flush() {
      if (held) emit(masker.unmask(held));
      held = '';
    },
  };
}
