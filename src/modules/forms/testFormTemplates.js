/**
 * Ready-made test forms for the HCW Activity Form. A starting point: the person picks one in
 * Form Master, edits it to what the client asks for and saves it.
 * `min`/`max` only stop typing mistakes. They are not medical ranges and nothing here judges a result.
 */
const number = (key, label, min, max, extra = {}) => ({ key, label, type: 'number', required: true, min, max, width: 'half', options: [], ...extra });
const choice = (key, label, options, extra = {}) => ({ key, label, type: 'radio', required: true, options, width: 'half', ...extra });
const YES_NO = ['Yes', 'No'];
const optional = { required: false };

const form = (name, code, description, fields) => ({ name, code, category: 'HCW_ACTIVITY', description, fields });

export const TEST_FORM_TEMPLATES = [
  form('BMD Test', 'BMD_TEST', 'Bone density values for each patient', [
    number('tScore', 'T-score', -10, 10),
    number('zScore', 'Z-score', -10, 10, optional),
    choice('boneResult', 'Result', ['Normal', 'Osteopenia', 'Osteoporosis']),
    choice('pastFracture', 'Past fracture', YES_NO, optional),
  ]),
  form('Blood Sugar Test', 'BLOOD_SUGAR_TEST', 'Blood sugar and HbA1c for each patient', [
    choice('sugarTiming', 'Test taken', ['Fasting', 'After food', 'Random']),
    number('bloodSugar', 'Blood sugar (mg/dL)', 10, 1000),
    number('hba1c', 'HbA1c (%)', 2, 25, optional),
    choice('knownDiabetes', 'Known diabetes', YES_NO, optional),
  ]),
  form('Blood Pressure Test', 'BLOOD_PRESSURE_TEST', 'Blood pressure and pulse for each patient', [
    number('systolic', 'Upper BP (mmHg)', 40, 320),
    number('diastolic', 'Lower BP (mmHg)', 20, 220),
    number('pulse', 'Pulse (per minute)', 20, 300, optional),
    choice('knownHighBp', 'Known high BP', YES_NO, optional),
  ]),
  form('Lung Function Test', 'LUNG_FUNCTION_TEST', 'Spirometry values for each patient', [
    number('fev1', 'FEV1 (litres)', 0, 10),
    number('fvc', 'FVC (litres)', 0, 12),
    number('fev1Fvc', 'FEV1/FVC (%)', 0, 100, optional),
    choice('smoker', 'Smoker', ['Never', 'Past', 'Current'], optional),
  ]),
  form('Uroflowmetry Test', 'UROFLOWMETRY_TEST', 'Urine flow values for each patient', [
    number('maxFlow', 'Maximum flow, Qmax (mL/s)', 0, 100),
    number('averageFlow', 'Average flow, Qave (mL/s)', 0, 100),
    number('voidedVolume', 'Voided volume (mL)', 0, 2000),
    number('flowTime', 'Flow time (seconds)', 0, 900, optional),
  ]),
  form('Nerve Test', 'NERVE_TEST', 'Foot vibration (VPT) values for each patient', [
    number('vptRight', 'Right foot VPT (volts)', 0, 100),
    number('vptLeft', 'Left foot VPT (volts)', 0, 100),
    { key: 'nerveSymptoms', label: 'Symptoms', type: 'checkbox_group', required: false, width: 'full', options: ['Numbness', 'Tingling', 'Burning', 'Pain'] },
    choice('knownDiabetes', 'Known diabetes', YES_NO, optional),
  ]),
  form('Diet Check', 'DIET_CHECK', 'Height, weight and diet for each patient', [
    number('heightCm', 'Height (cm)', 30, 250),
    number('weightKg', 'Weight (kg)', 1, 350),
    number('waistCm', 'Waist (cm)', 20, 250, optional),
    choice('dietType', 'Diet', ['Vegetarian', 'Egg', 'Non-vegetarian'], optional),
  ]),
  form('Haemoglobin Test', 'HAEMOGLOBIN_TEST', 'Haemoglobin value for each patient', [
    number('haemoglobin', 'Haemoglobin (g/dL)', 1, 30),
  ]),
  form('Cholesterol Test', 'CHOLESTEROL_TEST', 'Cholesterol values for each patient', [
    number('totalCholesterol', 'Total cholesterol (mg/dL)', 20, 1000),
    number('hdl', 'HDL (mg/dL)', 1, 300, optional),
    number('ldl', 'LDL (mg/dL)', 1, 800, optional),
    number('triglycerides', 'Triglycerides (mg/dL)', 10, 5000, optional),
  ]),
];
