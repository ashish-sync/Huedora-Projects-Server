/**
 * Submits the WhatsApp messages in docs/whatsapp-centre/04-messages-for-approval.md to Meta.
 * Without --send it only shows what would be submitted. Messages already at Meta are skipped.
 *
 *   node scripts/submit-whatsapp-templates.mjs --site https://live-address           (check)
 *   node scripts/submit-whatsapp-templates.mjs --site https://live-address --send    (submit)
 *   add --update to also replace older wording already at Meta (not possible while it is in review)
 *   add --camp-one for only the new Camp One messages
 *   add --status to only show what Meta holds for these messages
 *   add --all for the second group too, and --skip name_one,name_two to leave some out
 *
 * Needs WHATSAPP_ACCESS_TOKEN and WHATSAPP_WABA_ID in the server .env to submit.
 */
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const PLACEHOLDER = 'https://YOUR-TYLO-ONE-ADDRESS';
const root = new URL('../', import.meta.url);

/** Reads name, wording and samples of each message; `first` marks the "Submit first" group, `campOne` the new Camp One messages. */
export function readMessages(markdown) {
  return markdown.replace(/\r\n/g, '\n').split(/^## /m).slice(1).flatMap((group) => group.split(/^### /m).slice(1).map((part) => ({
    name: /`([a-z0-9_]+)`/.exec(part)[1],
    body: /```text\n([\s\S]+?)\n```/.exec(part)[1],
    samples: [...part.slice(part.indexOf('Samples:')).matchAll(/^\d+\. (.+)$/gm)].map((m) => m[1]),
    link: /^Button: `(.+)` opens (\S+)$/m.exec(part)?.slice(1),
    quickReply: /^Quick reply: `(.+)`$/m.exec(part)?.[1],
    first: group.startsWith('Submit first'),
    campOne: group.startsWith('Camp One, new messages'),
  })));
}

function buttonsOf({ link, quickReply }, site) {
  const replies = quickReply ? [{ type: 'QUICK_REPLY', text: quickReply }] : [];
  if (!link) return replies;
  const url = link[1].replace(PLACEHOLDER, site);
  return [{ type: 'URL', text: link[0], url, ...(url.includes('{{1}}') ? { example: [url.replace('{{1}}', 'abc123')] } : {}) }, ...replies];
}

export function toMetaTemplate({ name, body, samples, ...rest }, site) {
  const buttons = buttonsOf(rest, site);
  return {
    name,
    language: 'en',
    category: 'UTILITY',
    components: [{ type: 'BODY', text: body, example: { body_text: [samples.map((s) => s.replace(PLACEHOLDER, site))] } },
      ...(buttons.length ? [{ type: 'BUTTONS', buttons }] : [])],
  };
}

/** Same wording and buttons as the version Meta holds. */
function sameContent(old, wanted) {
  const key = (components) => {
    const buttons = components.find((c) => c.type === 'BUTTONS')?.buttons || [];
    return JSON.stringify([components.find((c) => c.type === 'BODY')?.text, buttons.map((b) => [b.type, b.text, b.url || ''])]);
  };
  return key(old.components || []) === key(wanted.components);
}

async function main() {
  dotenv.config({ path: fileURLToPath(new URL('.env', root)), quiet: true });
  const args = process.argv.slice(2);
  const site = (args.includes('--site') ? args[args.indexOf('--site') + 1] || '' : '').replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+\.[^\s/]+$/.test(site)) throw new Error('Give the live address, for example: --site https://app.example.com');
  const markdown = fs.readFileSync(new URL('docs/whatsapp-centre/04-messages-for-approval.md', root), 'utf8');
  const skip = new Set(args.includes('--skip') ? (args[args.indexOf('--skip') + 1] || '').split(',') : []);
  const templates = readMessages(markdown).filter((m) => (args.includes('--camp-one') ? m.campOne : m.first || args.includes('--all')) && !skip.has(m.name)).map((m) => toMetaTemplate(m, site));

  const statusOnly = args.includes('--status');
  if (!args.includes('--send') && !statusOnly) {
    for (const t of templates) console.log(`${t.name}\n  ${t.components[0].text}\n  Samples: ${t.components[0].example.body_text[0].join(' | ')}${t.components[1] ? `\n  Button: ${t.components[1].buttons.map((b) => [b.text, b.url].filter(Boolean).join(' -> ')).join(', ')}` : ''}\n`);
    console.log(`${templates.length} messages ready. Nothing was submitted. Add --send to submit.`);
    return;
  }

  const { WHATSAPP_ACCESS_TOKEN: token, WHATSAPP_WABA_ID: waba, WHATSAPP_GRAPH_VERSION: version = 'v23.0' } = process.env;
  if (!token || !waba) throw new Error('Set WHATSAPP_ACCESS_TOKEN and WHATSAPP_WABA_ID in the server .env first');
  const call = async (method, query = '', body, path = `${waba}/message_templates`) => {
    const res = await fetch(`https://graph.facebook.com/${version}/${path}${query}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.error) {
      // Meta repeats a malformed token in its error text.
      throw new Error(String(json.error?.error_user_msg || json.error?.message || `Meta answered ${res.status}`).split(token).join('[token]'));
    }
    return json;
  };

  const account = await call('GET', '?fields=name', undefined, waba);
  console.log(`WhatsApp account: ${account.name}`);
  const existing = new Map();
  for (let after = ''; ;) {
    const page = await call('GET', `?limit=100&fields=id,name,language,status,category,components${after ? `&after=${encodeURIComponent(after)}` : ''}`);
    for (const t of page.data || []) if (t.language === 'en') existing.set(t.name, t);
    after = page.paging?.next ? page.paging.cursors?.after : '';
    if (!after) break;
  }
  for (const t of templates) {
    const old = existing.get(t.name);
    if (statusOnly) {
      console.log(`${t.name}: ${old ? `${old.status}, ${old.category}${sameContent(old, t) ? '' : ', with older wording'}` : 'not at Meta yet'}`);
      continue;
    }
    if (old && (sameContent(old, t) || !args.includes('--update'))) {
      console.log(`${t.name}: already at Meta (${old.status}, ${old.category})${sameContent(old, t) ? '' : ', with older wording'}`);
      continue;
    }
    if (old && !['APPROVED', 'REJECTED', 'PAUSED'].includes(old.status)) {
      console.log(`${t.name}: cannot be changed while ${old.status}. Run this again later.`);
      continue;
    }
    try {
      if (old) {
        await call('POST', '', { components: t.components }, old.id);
        console.log(`${t.name}: new wording submitted`);
        continue;
      }
      const made = await call('POST', '', t);
      console.log(`${t.name}: submitted (${made.status}, ${made.category})`);
    } catch (err) {
      process.exitCode = 1;
      console.log(`${t.name}: not submitted. ${err.message}`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
