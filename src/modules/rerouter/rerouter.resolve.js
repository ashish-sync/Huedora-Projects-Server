import {
  MAX_HIT_HISTORY,
  MAX_REDIRECT_HOPS,
  RerouteRule,
  isRuleExpired,
  parseRedirectUrl,
  pushCapped,
} from './rerouter.model.js';

/**
 * Merge incoming request query params onto a destination URL/path.
 * Destination keys win when both define the same parameter.
 */
export function preserveQueryParams(destinationUrl, incomingSearch = '') {
  const destRaw = String(destinationUrl || '').trim();
  if (!destRaw) return destRaw;

  const incoming = new URLSearchParams(
    String(incomingSearch || '').startsWith('?')
      ? String(incomingSearch).slice(1)
      : String(incomingSearch || ''),
  );

  let base;
  let isAbsolute;
  try {
    if (/^https?:\/\//i.test(destRaw)) {
      base = new URL(destRaw);
      isAbsolute = true;
    } else {
      base = new URL(destRaw.startsWith('/') ? destRaw : `/${destRaw}`, 'https://tylo.local');
      isAbsolute = false;
    }
  } catch {
    return destRaw;
  }

  const destParams = new URLSearchParams(base.search || '');
  for (const [key, value] of incoming.entries()) {
    if (!destParams.has(key)) destParams.append(key, value);
  }
  const qs = destParams.toString();
  base.search = qs ? `?${qs}` : '';

  if (isAbsolute) return base.toString();
  return `${base.pathname}${base.search}${base.hash || ''}`;
}

async function findActiveRuleByKey(sourceKey) {
  const key = String(sourceKey || '').trim();
  if (!key) return null;
  const row = await RerouteRule.findOne({
    sourceKey: key,
    isDeleted: false,
    isEnabled: true,
  });
  if (!row) return null;
  if (isRuleExpired(row)) return null;
  return row;
}

/**
 * Resolve a request URL/path through enabled, non-expired rules.
 * Follows chains with loop detection (max hops).
 */
export async function resolveReroute(rawUrl, { recordHit = false, req = null } = {}) {
  const parsed = parseRedirectUrl(rawUrl);
  if (!parsed.ok) {
    return { matched: false, reason: parsed.error };
  }

  const visited = new Set();
  let currentKey = parsed.sourceKey;
  let incomingSearch = parsed.search || '';
  let hops = 0;
  let lastRule = null;
  let finalDestination = null;

  while (hops < MAX_REDIRECT_HOPS) {
    if (visited.has(currentKey)) {
      return {
        matched: false,
        reason: 'Redirect loop detected',
        code: 'REDIRECT_LOOP',
        loopKey: currentKey,
      };
    }
    visited.add(currentKey);

    const rule = await findActiveRuleByKey(currentKey);
    if (!rule) break;

    lastRule = rule;
    hops += 1;

    const nextDest = preserveQueryParams(rule.destinationUrl, incomingSearch);
    finalDestination = nextDest;

    const nextParsed = parseRedirectUrl(nextDest);
    if (!nextParsed.ok) break;

    if (nextParsed.sourceKey === currentKey) {
      return {
        matched: false,
        reason: 'Redirect loop detected',
        code: 'REDIRECT_LOOP',
        loopKey: currentKey,
      };
    }

    // Continue chain only while the next path also has a rule.
    const nextRule = await findActiveRuleByKey(nextParsed.sourceKey);
    if (!nextRule) break;

    incomingSearch = nextParsed.search || '';
    currentKey = nextParsed.sourceKey;
  }

  if (hops >= MAX_REDIRECT_HOPS && lastRule) {
    const nextParsed = parseRedirectUrl(finalDestination);
    if (nextParsed.ok) {
      const dangling = await findActiveRuleByKey(nextParsed.sourceKey);
      if (dangling && !visited.has(dangling.sourceKey)) {
        return {
          matched: false,
          reason: 'Redirect chain too long',
          code: 'REDIRECT_CHAIN_TOO_LONG',
        };
      }
    }
  }

  if (!lastRule || !finalDestination) {
    return { matched: false };
  }

  if (recordHit) {
    await recordRedirectHit(lastRule, {
      requestPath: `${parsed.pathname}${parsed.search || ''}`,
      destination: finalDestination,
      req,
      hops,
    });
  }

  return {
    matched: true,
    ruleId: lastRule._id,
    sourceKey: parsed.sourceKey,
    sourceUrl: lastRule.sourceUrl,
    destinationUrl: finalDestination,
    hops,
    reason: lastRule.reason,
    expiresAt: lastRule.expiresAt || null,
  };
}

export async function recordRedirectHit(rule, { requestPath, destination, req, hops = 1 } = {}) {
  const entry = {
    at: new Date().toISOString(),
    requestPath: String(requestPath || ''),
    destination: String(destination || ''),
    hops: Number(hops) || 1,
    ip: req?.ip || '',
    userAgent: String(req?.headers?.['user-agent'] || '').slice(0, 240),
  };
  rule.hitHistory = pushCapped(rule.hitHistory, entry, MAX_HIT_HISTORY);
  rule.hitCount = Number(rule.hitCount || 0) + 1;
  rule.lastHitAt = entry.at;
  await rule.save();
  return entry;
}

/**
 * Ensure destination does not immediately point back at source (direct loop).
 * Also walks existing enabled rules for a short chain cycle including this mapping.
 */
export async function assertNoRedirectLoop(sourceKey, destinationUrl, { excludeId = null } = {}) {
  const dest = parseRedirectUrl(destinationUrl);
  if (!dest.ok) return;

  if (dest.sourceKey === sourceKey) {
    const err = new Error('Destination cannot point back to the same source path');
    err.code = 'REDIRECT_LOOP';
    throw err;
  }

  const visited = new Set([sourceKey]);
  let key = dest.sourceKey;
  for (let i = 0; i < MAX_REDIRECT_HOPS; i += 1) {
    if (visited.has(key)) {
      const err = new Error('This mapping would create a redirect loop');
      err.code = 'REDIRECT_LOOP';
      throw err;
    }
    visited.add(key);
    const row = await RerouteRule.findOne({ sourceKey: key, isDeleted: false, isEnabled: true });
    if (!row) return;
    if (excludeId && String(row._id) === String(excludeId)) return;
    if (isRuleExpired(row)) return;
    const next = parseRedirectUrl(row.destinationUrl);
    if (!next.ok) return;
    key = next.sourceKey;
  }
}
