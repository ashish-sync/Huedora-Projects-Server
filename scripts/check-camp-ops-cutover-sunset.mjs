#!/usr/bin/env node
/**
 * TEMPORARY: fail CI/verify once the Camp Ops cutover gate must be deleted.
 *
 * Before IST 2026-12-10 → pass (gate is still allowed).
 * On/after IST 2026-12-10 → fail if cutover modules, imports, or tests remain.
 *
 * Delete this script together with the cutover cleanup.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SUNSET_DATE = '2026-12-10';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const FORBIDDEN_AFTER_SUNSET = [
  'src/modules/campOps/campOps.rulesCutover.js',
  'src/modules/campOps/campOps.rulesCutover.test.js',
];

const SCAN_ROOTS = [
  path.join(repoRoot, 'src'),
];

const FORBIDDEN_IMPORT_RE = /campOps\.rulesCutover|isOnOrAfterCampOpsRulesCutover|CAMP_OPS_RULES_CUTOVER/;

function istTodayIso(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage') continue;
      walkFiles(full, out);
      continue;
    }
    if (/\.(js|jsx|mjs|cjs|ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const today = istTodayIso();
if (today < SUNSET_DATE) {
  console.log(`[cutover-sunset] IST ${today} is before ${SUNSET_DATE}; temporary gate still allowed.`);
  process.exit(0);
}

const violations = [];

for (const rel of FORBIDDEN_AFTER_SUNSET) {
  const abs = path.join(repoRoot, rel);
  if (fs.existsSync(abs)) {
    violations.push(`temporary cutover file still present: ${rel}`);
  }
}

for (const root of SCAN_ROOTS) {
  for (const file of walkFiles(root)) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    if (FORBIDDEN_AFTER_SUNSET.includes(rel)) continue;
    if (rel.includes('check-camp-ops-cutover-sunset')) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (FORBIDDEN_IMPORT_RE.test(text)) {
      violations.push(`cutover reference remains in ${rel}`);
    }
  }
}

if (violations.length) {
  console.error(`[cutover-sunset] IST ${today} >= ${SUNSET_DATE}. Remove the temporary Camp Ops cutover gate:`);
  for (const item of violations) console.error(`  - ${item}`);
  console.error('Keep permanent new rules; delete gate modules + branching.');
  process.exit(1);
}

console.log(`[cutover-sunset] IST ${today}: no temporary cutover artifacts found.`);
process.exit(0);
