import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContactExportRows,
  CONTACT_DOCUMENT_HEADERS,
  CONTACT_EXPORT_HEADERS,
  CONTACT_HEADERS,
  CONTACT_SAMPLE_ROWS,
  mergeProviderEmployee,
  normalizeImportEmployee,
  resolveBinaryDocumentStatus,
  resolveEducationalCertificateStatus,
} from './contact.excel.js';

test('sample headers match Directory Record form without agency link column', () => {
  assert.deepEqual(CONTACT_HEADERS, [
    'Full Name',
    'Email ID',
    'Contact Number',
    'Contact Category',
    'Resource Type',
    'Profession / Role',
    'Street Address',
    'State',
    'City / District',
    'PAN Number',
    'Aadhaar Number',
    'UPI ID',
    'IFSC Code',
    'Bank Name',
    'Account Number',
    'Employee Full Name',
    'Employee Contact Number',
    'Employee Profession / Role',
  ]);
  assert.ok(!CONTACT_HEADERS.includes('Service Provider (agency)'));

  for (const row of CONTACT_SAMPLE_ROWS) {
    assert.equal(row.length, CONTACT_HEADERS.length);
  }

  const individual = CONTACT_SAMPLE_ROWS.find((r) => r[4] === 'Individual');
  assert.ok(individual);
  assert.equal(individual[15], '');
  assert.equal(individual[16], '');
  assert.equal(individual[17], '');

  const spEmployeeRow = CONTACT_SAMPLE_ROWS.find((r) => r[4] === 'Service Provider');
  assert.ok(spEmployeeRow);
  assert.equal(spEmployeeRow[15], 'Ravi Kumar');
  assert.equal(spEmployeeRow[16], '9111000001');
  assert.equal(spEmployeeRow[17], 'Nurse');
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

  const ravi = rows.find((r) => r[15] === 'Ravi Kumar');
  assert.ok(ravi);
  assert.equal(ravi[0], 'Care Agency');
  assert.equal(ravi[4], 'Service Provider');
  assert.equal(ravi[16], '9111000001');

  const individual = rows.find((r) => r[0] === 'Solo Nurse');
  assert.ok(individual);
  assert.equal(individual.length, CONTACT_EXPORT_HEADERS.length);
  assert.equal(individual[15], '');
  assert.equal(individual[4], 'Individual');
});

test('export includes the six document status columns with Present, Not Present, and Approved values', () => {
  assert.deepEqual(CONTACT_DOCUMENT_HEADERS, [
    'Aadhaar Card – Front',
    'Aadhaar Card – Back',
    'PAN Card',
    'Passbook / Cheque',
    'Educational Certificate',
    'Resume',
  ]);
  assert.deepEqual(CONTACT_EXPORT_HEADERS, [
    ...CONTACT_HEADERS,
    ...CONTACT_DOCUMENT_HEADERS,
  ]);

  assert.equal(resolveBinaryDocumentStatus(''), 'Not Present');
  assert.equal(resolveBinaryDocumentStatus('   '), 'Not Present');
  assert.equal(resolveBinaryDocumentStatus('/uploads/contacts/pan.pdf'), 'Present');

  assert.equal(resolveEducationalCertificateStatus('', { indicator: 'green' }), 'Not Present');
  assert.equal(resolveEducationalCertificateStatus('/uploads/contacts/edu.pdf', null), 'Present');
  assert.equal(resolveEducationalCertificateStatus('/uploads/contacts/edu.pdf', { indicator: 'amber' }), 'Present');
  assert.equal(resolveEducationalCertificateStatus('/uploads/contacts/edu.pdf', { indicator: 'red' }), 'Present');
  assert.equal(resolveEducationalCertificateStatus('/uploads/contacts/edu.pdf', { indicator: 'green' }), 'Approved');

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
  assert.equal(docRow[idx['Educational Certificate']], 'Approved');
  assert.equal(docRow[idx['Resume']], 'Present');

  const nurseRow = rows.find((r) => r[0] === 'Pending Nurse');
  assert.equal(nurseRow[idx['Aadhaar Card – Front']], 'Not Present');
  assert.equal(nurseRow[idx['Aadhaar Card – Back']], 'Present');
  assert.equal(nurseRow[idx['PAN Card']], 'Not Present');
  assert.equal(nurseRow[idx['Passbook / Cheque']], 'Present');
  assert.equal(nurseRow[idx['Educational Certificate']], 'Present');
  assert.equal(nurseRow[idx['Resume']], 'Not Present');

  const emp1 = rows.find((r) => r[15] === 'Emp Approved');
  assert.equal(emp1[idx['PAN Card']], 'Present');
  assert.equal(emp1[idx['Educational Certificate']], 'Approved');

  const emp2 = rows.find((r) => r[15] === 'Emp Missing');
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
