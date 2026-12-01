import { istTodayIso } from './istTime.js';

/**
 * TEMPORARY: "CampOps Cutover Hard Gate"
 *
 * Execution + Financial rule pack:
 * - New rules for Camp Date on/after CAMP_OPS_RULES_CUTOVER_DATE.
 * - Auto-sunset on CAMP_OPS_RULES_CUTOVER_SUNSET_DATE (IST): gate disables and
 *   new rules apply to all camps. Delete this module + call-site branching by then.
 *
 * REMOVE BY: 10 December 2026 (CAMP_OPS_RULES_CUTOVER_SUNSET_DATE).
 */
/** Human name — say this when asking to clean up the temporary gate. */
export const CAMP_OPS_RULES_CUTOVER_NAME = 'CampOps Cutover Hard Gate';
export const CAMP_OPS_RULES_CUTOVER_DATE = '2026-12-01';
/** IST calendar day when the temporary gate auto-disables (inclusive). */
export const CAMP_OPS_RULES_CUTOVER_SUNSET_DATE = '2026-12-10';

/**
 * Normalize any campDate-ish value to YYYY-MM-DD, or '' if unknown/invalid.
 * Intentionally does not use Date parsing (avoids UTC day-shift).
 */
export function normalizeCampDateKey(campOrDate) {
  if (campOrDate == null || campOrDate === '') return '';
  if (typeof campOrDate === 'object') {
    return normalizeCampDateKey(campOrDate.campDate);
  }
  const raw = String(campOrDate).trim();
  if (!raw) return '';

  // YYYY-MM-DD or ISO datetime prefix
  const iso = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];

  // DD-MM-YYYY / DD/MM/YYYY
  const dmy = raw.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  return '';
}

/** True once the temporary cutover gate has auto-sunset (IST today). */
export function isCampOpsRulesCutoverSunsetReached(now = new Date()) {
  return istTodayIso(now) >= CAMP_OPS_RULES_CUTOVER_SUNSET_DATE;
}

/**
 * True when new Execution/Financial rules must apply.
 * After sunset → always true (temporary gate disabled).
 * Before sunset → Camp Date on/after cutover; missing/invalid campDate → false.
 */
export function isOnOrAfterCampOpsRulesCutover(campOrDate, now = new Date()) {
  if (isCampOpsRulesCutoverSunsetReached(now)) return true;
  const day = normalizeCampDateKey(campOrDate);
  if (!day) return false;
  return day >= CAMP_OPS_RULES_CUTOVER_DATE;
}
