/**
 * The team's camp brief for the screen Zen opens with: today's camps, arrivals, what needs attention
 * and tomorrow's gaps. Same scope and rules as the camp answers. Reads only; no AI.
 */
import { campBrief } from './skills/campAnswers.js';
import { campRules, zenAccess, zenLoaders } from './skills/readOnlyData.js';

/** @returns {Promise<object|null>} null when this user has no camp access */
export async function staffCampBrief({ user, now = new Date() }) {
  if (!zenAccess.canAccessCampModule(user)) return null;
  const today = campRules.istTodayIso(now);
  const { back, ahead } = campRules.ATTENTION_DAYS;
  const camps = await zenLoaders.campsToCheck(user, { from: campRules.addDaysIso(today, -back), to: campRules.addDaysIso(today, ahead) }, today);
  return campBrief(camps, { now, today, weatherFor: await zenLoaders.savedCampWeather(camps, now) });
}
