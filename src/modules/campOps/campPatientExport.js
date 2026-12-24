/**
 * Excel rows of tested patients, with the test columns of their own programme.
 * Admin and Super Admin only (see the routes). Phone numbers are never included.
 */
import { MAX_CAMP_EXPORT_ROWS, MAX_EXPORT_ROWS } from '../../utils/spreadsheetLimits.js';
import { AppError } from '../../utils/helpers.js';
import { CampOpsCampPatient, CampOpsConsent, CampOpsPatientForm } from './campOps.model.js';

const BASE = ['Camp ID', 'Camp Date', 'Doctor', 'City', 'Patient No.', 'Age', 'Gender', 'Consent'];
const HOW = { verified: 'By code', paper: 'Signed paper form' };

function cellValue({ value, type }) {
  if (Array.isArray(value)) return value.join(', ');
  if (value === true) return 'Yes';
  if (type === 'number' || type === 'currency') {
    const number = Number(value);
    return Number.isFinite(number) ? number : value;
  }
  return value;
}

/** Test columns in form order; a value whose field was later taken off the form still gets a column. */
function testColumns(forms, patients) {
  const labels = new Map();
  const add = (row) => { if (row?.key && !labels.has(row.key)) labels.set(row.key, row.label || row.key); };
  // Newest form first, so its order and wording win.
  [...forms].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).forEach((form) => form.testFields.forEach(add));
  patients.forEach((patient) => (patient.tests || []).forEach(add));
  const used = new Set([...BASE, 'Test Report']);
  return [...labels].map(([key, label]) => {
    let header = label;
    for (let n = 2; used.has(header); n += 1) header = `${label} (${n})`;
    used.add(header);
    return { key, header };
  });
}

/** @returns {Promise<{ headers: string[], rows: any[][] }>} */
export async function patientExport(camps) {
  if (camps.length > MAX_CAMP_EXPORT_ROWS) throw new AppError('Too many camps. Pick a shorter date range.', 400, 'VALIDATION_ERROR');
  const byCamp = { campRefId: { $in: camps.map((camp) => String(camp._id)) } };
  const [all, consents, forms] = await Promise.all([
    CampOpsCampPatient.find({ ...byCamp, isDeleted: false }),
    CampOpsConsent.find({ ...byCamp, role: 'patient' }),
    CampOpsPatientForm.find(byCamp),
  ]);
  const patients = all.filter((patient) => patient.testedAt);
  if (!patients.length) throw new AppError('No tested patients found', 404, 'NOT_FOUND');
  // Never hand over a file that silently misses patients.
  if (patients.length > MAX_EXPORT_ROWS) {
    throw new AppError(`More than ${MAX_EXPORT_ROWS.toLocaleString('en-IN')} patients. Pick a shorter date range.`, 400, 'VALIDATION_ERROR');
  }
  const columns = testColumns(forms, patients);
  const consentById = new Map(consents.map((row) => [String(row._id), row]));
  const byCampId = Map.groupBy(patients, (patient) => String(patient.campRefId));
  const ordered = [...camps].sort((a, b) => String(a.campDate).localeCompare(String(b.campDate)) || String(a.campId).localeCompare(String(b.campId)));
  const rows = ordered.flatMap((camp) => (byCampId.get(String(camp._id)) || [])
    .sort((a, b) => a.serial - b.serial)
    .map((patient) => {
      const values = new Map((patient.tests || []).map((row) => [row.key, cellValue(row)]));
      return [
        camp.campId || '', camp.campDate || '', camp.doctorName || '', camp.city || '',
        patient.serial, patient.age, patient.gender, HOW[consentById.get(String(patient.consentId))?.status] || '',
        ...columns.map(({ key }) => values.get(key) ?? ''),
        patient.report?.url ? 'Yes' : 'No',
      ];
    }));
  return { headers: [...BASE, ...columns.map((column) => column.header), 'Test Report'], rows };
}
