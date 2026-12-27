import test from 'node:test';
import assert from 'node:assert/strict';
import { aiEventToCampRow } from './eventExtractor/normalize.js';
import { matchImportColumns } from './import/importColumnMatcher.js';
import { isDoctorPhoneLabel } from './import/pasteFieldRegistry.js';
import { extractManualPasteFields } from './manualPaste.extract.js';

const DOCTOR = '9876543210';
const REP = '9811111111';

test('a doctor\'s number in a paste is never the contact number', () => {
  const phone = (lines) => extractManualPasteFields(`Client: Intas\nDoctor Name: Dr Rao\n${lines}\nCity: Pune`).row.fieldPersonPhone;
  for (const label of ['Doctor Mobile', 'Dr Contact No', 'Dr. Mobile No', 'Doctor Phone', 'Doctor Contact Number']) {
    assert.equal(phone(`${label}: ${DOCTOR}`), '', label);
  }
  assert.equal(phone(`Dr Mobile: ${DOCTOR}\nSE Name: Vikram\nSE Mobile: ${REP}`), REP);
  assert.equal(phone(`Mobile No: ${REP}`), REP, 'a plain number is still the contact');
});

test('a doctor\'s number column in a file is left out', () => {
  for (const header of ['Doctor Mobile', 'Dr Mobile No', 'Dr. Contact', 'Doctor Phone']) {
    assert.deepEqual(matchImportColumns(['Client Name', header]).mapping, { clientName: 'Client Name' }, header);
  }
  assert.equal(matchImportColumns(['Mobile No']).mapping.fieldPersonPhone, 'Mobile No');
  assert.equal(matchImportColumns(['Doctor Name']).mapping.doctorName, 'Doctor Name');
  assert.equal(isDoctorPhoneLabel('Doctor Code'), false);
});

test('nor when AI reads the message', () => {
  const read = (people) => aiEventToCampRow({ people }).fieldPersonPhone;
  const doctor = { role: 'Doctor', name: 'Rao', mobileNumbers: [DOCTOR] };
  assert.equal(read([doctor]), '');
  assert.equal(read([doctor, { role: 'SE', name: 'Vikram', mobileNumbers: [] }]), '');
  assert.equal(read([doctor, { role: 'SE', name: 'Vikram', mobileNumbers: [REP] }]), REP);
  assert.equal(read([{ role: 'MR', name: 'Vikram', mobileNumbers: [REP] }]), REP);
});
