/**
 * What the healthcare worker records for each patient of a camp: the test fields (from the
 * programme's Activity Form) and the test report rule. Both come from Client Master until the
 * worker first saves something; from then on the camp keeps its own copy, so later edits to the
 * form or the rule never change a camp that is already running.
 */
import { FormMaster } from '../forms/form.model.js';
import { extraFormFields, UPLOAD_FIELD_TYPES } from '../forms/formFieldRuntime.js';
import { normalizeCampName } from './campOps.constants.js';
import { NON_TEST_FIELD_KEYS } from './campConsent.constants.js';
import { CampOpsClientMaster, CampOpsPatientForm } from './campOps.model.js';

export const TEST_REPORT_RULES = Object.freeze(['off', 'optional', 'required']);
export const readTestReportRule = (value) => (TEST_REPORT_RULES.includes(value) ? value : 'optional');

const text = (value) => String(value ?? '').trim();
const matchKey = (value) => text(value).toLowerCase().replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ');
const methodKey = (value) => matchKey(normalizeCampName(value) || value);

/** Same client is checked by the caller; this compares division and method. */
export function campMatchesProgramme(camp, programme) {
  return matchKey(programme.programName) === matchKey(camp.campaignType)
    && methodKey(programme.campName) === methodKey(camp.campaignName);
}

/** The camp's own programme (client + division + method). Never guesses from another programme. */
async function programmeForCamp(camp) {
  if (!camp?.clientId) return null;
  const rows = await CampOpsClientMaster.find({ isDeleted: false, clientId: String(camp.clientId) });
  return rows.find((row) => row.isActive !== false && campMatchesProgramme(camp, row)) || null;
}

/** The camp's own copy. If two first actions ever arrive together, the older copy counts. */
async function keptForm(camp) {
  const rows = await CampOpsPatientForm.find({ campRefId: String(camp._id) });
  return rows.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))[0] || null;
}

/** @returns {Promise<{ enabled: boolean, testFields: object[], testReport: string }>} */
export async function consentConfigForCamp(camp) {
  const programme = await programmeForCamp(camp);
  // The switch itself stays live, so it can still be turned off for every camp at once.
  if (programme && programme.digitalConsent !== true) return { enabled: false, testFields: [], testReport: 'off' };
  const kept = await keptForm(camp);
  if (kept) return { enabled: true, testFields: kept.testFields, testReport: readTestReportRule(kept.testReport) };
  // Someone already began this camp on the older form: it stays on that form to the end.
  if (!programme || camp.executorFormStatus) return { enabled: false, testFields: [], testReport: 'off' };

  const form = programme.activityFormMasterId
    ? await FormMaster.findOne({ _id: String(programme.activityFormMasterId), isDeleted: false })
    : null;
  const fields = extraFormFields(form?.fields, NON_TEST_FIELD_KEYS)
    .filter((field) => !UPLOAD_FIELD_TYPES.has(field.type));
  return {
    enabled: true,
    testReport: readTestReportRule(programme.testReport),
    testFields: fields.length ? fields : [{
      key: 'result', label: `${text(camp.campaignName) || 'Test'} result`, type: 'text', required: true, options: [], maxLength: 200,
    }],
  };
}

/** Called before the first save of a camp: from here its test fields and report rule are fixed. */
export async function keepPatientForm(camp) {
  const { enabled, testFields, testReport } = await consentConfigForCamp(camp);
  if (!enabled || await keptForm(camp)) return;
  await CampOpsPatientForm.create({
    campRefId: String(camp._id),
    campId: camp.campId || '',
    testFields: JSON.parse(JSON.stringify(testFields)),
    testReport,
    startedAt: new Date().toISOString(),
  });
}
