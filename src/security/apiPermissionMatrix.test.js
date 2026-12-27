/**
 * Static API × RBAC matrix: every mutating /api route module must declare
 * authenticate + requirePermission (or requireAdmin / public allowlist).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modulesRoot = path.resolve(__dirname, '../modules');

/** Routes that use token auth, parent-mounted auth, or signed-URL patterns */
const PUBLIC_ROUTE_FILES = new Set([
  'auth.routes.js',
  'recipient.routes.js', // signing links
  'selfVerify.routes.js', // invite token
  'requestUpload.routes.js', // custodian upload token
  'campExecute.routes.js', // hashed execution invite token
  // Doctor / patient consent page: random link kept as a hash, rate-limited, one camp only. The rest runs on the HCW's Activity Link.
  'campConsent.routes.js',
  'campFeedback.routes.js', // client feedback form: random link kept as a hash, rate-limited, one camp only
  'campRequestForm.routes.js', // hashed program request form token
  'clientOne.routes.js', // Client One PIN session (public)
  'campOps.whatsapp.routes.js', // webhook
  'whatsappWebhook.routes.js', // Meta webhook — HMAC-signed, no session (WhatsApp Centre ADR-005)
  'breaksHelper.routes.js', // Windows helper — signs in with the approved PC's own key
  'file.routes.js', // signed JWT file links + authenticate on path catch-all
  // Public support intake (POST /requests + ticket lookup). Admin triage lives in support.admin.routes.js.
  'support.routes.js',
  // Public PROOF certificate verification (no login). Rate-limited; read-only verify only.
  'proof.routes.js',
]);

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (name.endsWith('.routes.js')) out.push(full);
  }
  return out;
}

function analyzeRouteFile(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const base = path.basename(filePath);
  const hasAuthenticate =
    (/authenticate/.test(src) && /router\.use\(\s*authenticate/.test(src)) ||
    /authenticate\s*,/.test(src) ||
    /,\s*authenticate\s*,/.test(src) ||
    /router\.(get|post|put|patch|delete)\([^)]*authenticate/.test(src);
  const hasRequirePermission = /requirePermission\s*\(/.test(src);
  // requireAdmin is used both as requireAdmin() and as bare middleware (router.use(requireAdmin) / route arg).
  // requireCampAdmin (campOps.auth.js) is the Camp One version: Admin / Super Admin only.
  const hasRequireAdmin = /requireAdmin\s*\(/.test(src) || /\brequire(?:Camp)?Admin\b/.test(src);
  const mutating = /router\.(post|put|patch|delete)\s*\(/.test(src);
  const getters = /router\.get\s*\(/.test(src);
  return {
    base,
    filePath,
    hasAuthenticate,
    hasRequirePermission,
    hasRequireAdmin,
    mutating,
    getters,
    publicAllow: PUBLIC_ROUTE_FILES.has(base),
  };
}

test('API×RBAC matrix: authenticated modules gate mutations with permissions', () => {
  const files = walk(modulesRoot);
  assert.ok(files.length > 20, 'expected many route modules');
  const gaps = [];
  for (const file of files) {
    const info = analyzeRouteFile(file);
    if (info.publicAllow) continue;
    if (!info.mutating && !info.getters) continue;
    if (!info.hasAuthenticate) {
      gaps.push(`${info.base}: missing router.use(authenticate)`);
      continue;
    }
    if (info.mutating && !info.hasRequirePermission && !info.hasRequireAdmin) {
      gaps.push(`${info.base}: mutating routes without requirePermission/requireAdmin`);
    }
  }
  assert.deepEqual(gaps, [], gaps.join('\n'));
});

test('IDOR hardening: entity GET-by-id handlers must not omit isDeleted filter when soft-delete exists', () => {
  const files = walk(modulesRoot);
  const risky = [];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const base = path.basename(file);
    if (PUBLIC_ROUTE_FILES.has(base)) continue;
    // Flag findOne({ _id: req.params.id }) without isDeleted nearby (heuristic)
    const re = /findOne\(\s*\{\s*_id:\s*req\.params\.id\s*\}\s*\)/g;
    let m;
    while ((m = re.exec(src))) {
      const window = src.slice(Math.max(0, m.index - 80), m.index + 120);
      if (!/isDeleted/.test(window)) {
        risky.push(`${base}: findOne(_id) without isDeleted in window`);
      }
    }
  }
  // Soft warning threshold — any hits are potential IDOR/soft-delete leaks
  assert.deepEqual(risky, [], risky.join('\n'));
});
