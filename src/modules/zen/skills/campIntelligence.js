/**
 * Skills: camp intelligence for the team.
 *   camp_attention  "What needs attention?", "Camps at risk in Pune tomorrow"
 *   camp_live       "Show today's camps live", "Who has not reached yet?"
 *   camp_insights   "How are our camps doing this month?", "Compare camps this month and last month"
 * Privacy: server_only. The rules are plain code, so an answer costs no AI credits, is the same every
 * time, and camp details go straight to the user's browser. HCW phone numbers are never included.
 * Access: Camp One read, limited to the programmes the user may see, like Sab Theek.
 */
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { coreCompanyName } from './askShared.js';
import {
  attentionAnswer,
  attentionRange,
  insightPeriods,
  insightsAnswer,
  liveAnswer,
  matchAttention,
  matchInsights,
  matchLive,
} from './campAnswers.js';
import { campRules, zenAccess, zenLoaders } from './readOnlyData.js';

const forbiddenText = 'You don’t have access to Camp One, so I can’t check camps for you. Ask your admin if you need it.';
const canUse = ({ user }) => zenAccess.canAccessCampModule(user);

function namedOnly({ party, place }) {
  const extra = [];
  if (party) extra.push({ clientName: new RegExp(escapeRegex(coreCompanyName(party)), 'i') });
  if (place) {
    const re = new RegExp(escapeRegex(place), 'i');
    extra.push({ $or: [{ city: re }, { state: re }] });
  }
  return extra;
}

export const campAttention = {
  id: 'camp_attention',
  title: 'Camps needing action, with the reason and next step',
  privacy: 'server_only',
  match: matchAttention,
  canUse,
  async run({ params, user, now = new Date() }) {
    const today = campRules.istTodayIso(now);
    const range = attentionRange(params.question || '', today, now);
    const camps = await zenLoaders.campsToCheck(user, range, today, namedOnly(params));
    const weatherFor = await zenLoaders.savedCampWeather(camps, now);
    return attentionAnswer(camps, { now, today, range, params, weatherFor });
  },
  forbiddenText,
};

export const campLive = {
  id: 'camp_live',
  title: 'How today’s camps are going right now',
  privacy: 'server_only',
  match: matchLive,
  canUse,
  async run({ params, user, now = new Date() }) {
    const today = campRules.istTodayIso(now);
    const [camps] = await zenLoaders.campsForRules(user, [{ days: { from: today, to: today }, fields: campRules.CAMP_TODAY_FIELDS }], namedOnly(params));
    return liveAnswer(camps, { now, today, params });
  },
  forbiddenText,
};

export const campInsights = {
  id: 'camp_insights',
  title: 'Camp results for a period, compared with the one before',
  privacy: 'server_only',
  /** Compares by itself, so a comparison needs no AI planning. */
  compares: true,
  match: matchInsights,
  canUse,
  async run({ params, user, now = new Date() }) {
    const { current, previous } = insightPeriods(params.question || '', now);
    const [camps, before] = await zenLoaders.campsForRules(user, [current, previous].map((days) => ({ days, fields: campRules.CAMP_PERIOD_FIELDS })), namedOnly(params));
    return insightsAnswer({ camps, range: current, now }, { camps: before, range: previous }, { params });
  },
  forbiddenText,
};
