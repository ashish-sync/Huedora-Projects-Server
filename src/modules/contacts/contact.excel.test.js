import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContactExportRows,
  CONTACT_DOCUMENT_HEADERS,
  CONTACT_EXPORT_HEADERS,
  CONTACT_HEADERS,
  CONTACT_LEAD_HEADERS,
  CONTACT_SAMPLE_ROWS,
  mergeProviderEmployee,
  normalizeImportEmployee,
  resolveBinaryDocumentStatus,
  resolveEducationalCertificateStatus,
} from './contact.excel.js';
import { deriveQieIndicator, QIE_STATUSES } from '../qie/qieStatus.js';

test('sample headers match Directory Record form without agency link column', () => {
  assert.deepEqual(CONTACT_HEADERS, [
    'Full Name',
    'Email ID',
    'Contact Number',
    'Contact Category',
    'Association',
    'Profession / Role',
    'Date of Birth',
    'Street Address',
    'State',
    'City / District',
    'PIN Code',
    'PAN Number',
    'Aadhaar Number',
    'UPI ID',
    'IFSC Code',
    'Bank Name',
    'Account Number',
    'Employee Full Name',
    'Employee Contact Number',
    'Employee Profession / Role',
    'Employee Date of Birth',
    'Employee PIN Code',
    'Employee City',
    'Employee State',
  ]);
  const employeeCells = (row) => CONTACT_HEADERS.flatMap((h, i) => (h.startsWith('Employee ') ? [row[i]] : []));
  assert.ok(!CONTACT_HEADERS.includes('Service Provider (agency)'));

  for (const row of CONTACT_SAMPLE_ROWS) {
    assert.equal(row.length, CONTACT_HEADERS.length);
  }

  const individual = CONTACT_SAMPLE_ROWS.find((r) => r[4] === 'Individual');
  assert.ok(individual);
  assert.ok(employeeCells(individual).every((v) => v === ''));

  const spEmployeeRow = CONTACT_SAMPLE_ROWS.find((r) => r[4] === 'Service Provider');
  assert.ok(spEmployeeRow);
  assert.deepEqual(employeeCells(spEmployeeRow), ['Ravi Kumar', '9111000001', 'Nurse', '15-08-1995', '411001', 'Pune', 'Maharashtra']);
});

test('export puts Service Provider employees into Employee Details columns', () => {
  const rows = buildContactExportRows([
    {
      _id: 'sp1',
      name: 'Care Agency',
      email: 'ops@care.example',
      contactCategory: 'Healthcare Worker',
      resourceType: 'Service Provider',
      contact: '9000000001',
      city: 'Pune',
      state: 'Maharashtra',
      address: '22 Service Lane',
      providerEmployees: [
        { id: 'e1', name: 'Ravi Kumar', mobile: '9111000001', profession: 'Nurse' },
        { id: 'e2', name: 'Anita Desai', mobile: '9111000002', profession: 'Doctor' },
      ],
    },
    {
      _id: 'c1',
      name: 'Solo Clinic',
      contactCategory: 'Client',
      resourceType: '',
      contact: '9000000002',
      city: 'Mumbai',
      state: 'Maharashtra',
    },
    {
      _id: 'ind1',
      name: 'Solo Nurse',
      contactCategory: 'Healthcare Worker',
      resourceType: 'Individual',
      contact: '9111000099',
      serviceProviderContactId: 'sp1',
      serviceProviderName: 'Care Agency',
    },
  ]);

  assert.equal(rows.length, 4); // 2 SP employee rows + client + individual
  assert.equal(CONTACT_EXPORT_HEADERS.length, rows[0].length);

  const at = (row, header) => row[CONTACT_EXPORT_HEADERS.indexOf(header)];
  const ravi = rows.find((r) => r[0] === 'Ravi Kumar');
  assert.ok(ravi);
  assert.equal(at(ravi, 'Employee Full Name'), 'Ravi Kumar');
  assert.equal(ravi[1], 'Care Agency');
  assert.equal(at(ravi, 'Full Name'), 'Care Agency');
  assert.equal(at(ravi, 'Association'), 'Service Provider');
  assert.equal(at(ravi, 'Employee Contact Number'), '9111000001');

  const individual = rows.find((r) => r[0] === 'Solo Nurse');
  assert.ok(individual);
  assert.equal(individual.length, CONTACT_EXPORT_HEADERS.length);
  assert.equal(at(individual, 'Employee Full Name'), '');
  assert.equal(at(individual, 'Association'), 'Individual');
});

test('export includes the six document status columns and the certificate verification status', () => {
  assert.deepEqual(CONTACT_DOCUMENT_HEADERS, [
    'Aadhaar Card – Front',
    'Aadhaar Card – Back',
    'PAN Card',
    'Passbook / Cheque',
    'Educational Certificate',
    'Resume',
  ]);
  assert.deepEqual(CONTACT_EXPORT_HEADERS, [
    ...CONTACT_LEAD_HEADERS,
    ...CONTACT_HEADERS,
    ...CONTACT_DOCUMENT_HEADERS,
  ]);

  assert.equal(resolveBinaryDocumentStatus(''), 'Not Present');
  assert.equal(resolveBinaryDocumentStatus('   '), 'Not Present');
  assert.equal(resolveBinaryDocumentStatus('/uploads/contacts/pan.pdf'), 'Present');

  const URL = '/uploads/contacts/edu.pdf';
  assert.equal(resolveEducationalCertificateStatus('', { indicator: 'green' }), 'Not Present');
  assert.equal(resolveEducationalCertificateStatus(URL, null), 'Review pending');
  assert.equal(resolveEducationalCertificateStatus(URL, { indicator: 'green' }, true), 'Double Tick');

  // Every verification status, through the same indicator rule the app uses.
  const expected = {
    queued: 'Review pending',
    processing: 'Review pending',
    hr_review: 'Review pending',
    held: 'Review pending',
    escalated: 'Review pending',
    discrepancy: 'Rejected',
    rejected: 'Rejected',
    failed: 'Rejected',
    verified: 'Single Tick',
  };
  assert.deepEqual(Object.keys(expected).sort(), Object.values(QIE_STATUSES).sort());
  for (const [status, label] of Object.entries(expected)) {
    const indicator = deriveQieIndicator({
      storedPath: URL,
      status,
      ...(status === 'verified' ? { hrDecision: { action: 'approve' }, credentialVerification: { passed: true } } : {}),
    });
    assert.equal(resolveEducationalCertificateStatus(URL, { indicator, status }), label, status);
  }

  const idx = Object.fromEntries(CONTACT_EXPORT_HEADERS.map((h, i) => [h, i]));
  const rows = buildContactExportRows([
    {
      _id: 'hcw-approved',
      name: 'Approved Doctor',
      contactCategory: 'Healthcare Worker',
      resourceType: 'Individual',
      contact: '9876543210',
      aadhaarFrontUrl: '/uploads/contacts/af.jpg',
      aadhaarBackUrl: '',
      panCardCopyUrl: '/uploads/contacts/pan.pdf',
      passbookCopyUrl: '',
      educationalQualificationUrl: '/uploads/contacts/deg.pdf',
      educationalQie: { indicator: 'green', status: 'verified' },
      resumeUrl: '/uploads/contacts/cv.pdf',
    },
    {
      _id: 'hcw-present',
      name: 'Pending Nurse',
      contactCategory: 'Healthcare Worker',
      resourceType: 'Full-Time',
      contact: '9876543211',
      aadhaarFrontUrl: '',
      aadhaarBackUrl: '/uploads/contacts/ab.jpg',
      panCardCopyUrl: '',
      passbookCopyUrl: '/uploads/contacts/pb.pdf',
      educationalQualificationUrl: '/uploads/contacts/cert.pdf',
      educationalQie: { indicator: 'amber', status: 'hr_review' },
      resumeUrl: '',
    },
    {
      _id: 'sp-mixed',
      tyloCertified: true, // must not turn employee rows into Double Tick
      name: 'Staffing Co',
      contactCategory: 'Healthcare Worker',
      resourceType: 'Service Provider',
      contact: '9876543212',
      panCardCopyUrl: '/uploads/contacts/sp-pan.pdf',
      providerEmployees: [
        {
          id: 'emp-1',
          name: 'Emp Approved',
          mobile: '9000000011',
          profession: 'Nurse',
          educationalQualificationUrl: '/uploads/contacts/e1.pdf',
          educationalQie: { indicator: 'green', status: 'verified' },
        },
        {
          id: 'emp-2',
          name: 'Emp Missing',
          mobile: '9000000012',
          profession: 'Technician',
          educationalQualificationUrl: '',
        },
      ],
    },
  ]);

  assert.equal(rows.length, 4);

  const docRow = rows.find((r) => r[0] === 'Approved Doctor');
  assert.equal(docRow[idx['Aadhaar Card – Front']], 'Present');
  assert.equal(docRow[idx['Aadhaar Card – Back']], 'Not Present');
  assert.equal(docRow[idx['PAN Card']], 'Present');
  assert.equal(docRow[idx['Passbook / Cheque']], 'Not Present');
  assert.equal(docRow[idx['Educational Certificate']], 'Single Tick');
  assert.equal(docRow[idx['Resume']], 'Present');

  const nurseRow = rows.find((r) => r[0] === 'Pending Nurse');
  assert.equal(nurseRow[idx['Aadhaar Card – Front']], 'Not Present');
  assert.equal(nurseRow[idx['Aadhaar Card – Back']], 'Present');
  assert.equal(nurseRow[idx['PAN Card']], 'Not Present');
  assert.equal(nurseRow[idx['Passbook / Cheque']], 'Present');
  assert.equal(nurseRow[idx['Educational Certificate']], 'Review pending');
  assert.equal(nurseRow[idx['Resume']], 'Not Present');

  const emp1 = rows.find((r) => r[idx['Employee Full Name']] === 'Emp Approved');
  assert.equal(emp1[idx['PAN Card']], 'Present');
  assert.equal(emp1[idx['Educational Certificate']], 'Single Tick');

  const emp2 = rows.find((r) => r[idx['Employee Full Name']] === 'Emp Missing');
  assert.equal(emp2[idx['PAN Card']], 'Present');
  assert.equal(emp2[idx['Educational Certificate']], 'Not Present');
});

test('mergeProviderEmployee upserts by mobile and ignores empty employee cells', () => {
  assert.equal(normalizeImportEmployee({ name: '', mobile: '' }), null);

  const contact = { providerEmployees: [] };
  assert.equal(mergeProviderEmployee(contact, { name: 'Ravi', mobile: '9111000001', profession: 'Nurse' }), true);
  assert.equal(contact.providerEmployees.length, 1);
  assert.equal(mergeProviderEmployee(contact, { name: 'Ravi Kumar', mobile: '9111000001', profession: 'Nurse' }), true);
  assert.equal(contact.providerEmployees.length, 1);
  assert.equal(contact.providerEmployees[0].name, 'Ravi Kumar');
});
