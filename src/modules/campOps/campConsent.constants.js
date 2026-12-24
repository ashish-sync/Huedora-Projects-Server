/**
 * Digital consent for camps: wording, versions and limits. Pure data.
 *
 * WhatsApp template to create in Meta (category Utility, language en, name CAMP_CONSENT_TEMPLATE):
 *   A health camp needs your consent: {{1}}. Please read the details and respond here: {{2}}.
 *   If you do not know about this camp, please ignore this message.
 * {{1}} is the camp (clinic and date), {{2}} is the private consent link.
 */

export const CAMP_CONSENT_TEMPLATE = Object.freeze({
  name: process.env.CAMP_CONSENT_TEMPLATE || 'camp_consent_link',
  language: process.env.CAMP_CONSENT_TEMPLATE_LANGUAGE || 'en',
});

/**
 * Sent when a camp uses the doctor's yearly consent, so they always know and can say no.
 * {{1}} is the camp (clinic and date), {{2}} is the private link.
 */
export const CAMP_CONSENT_NOTICE_TEMPLATE = Object.freeze({
  name: process.env.CAMP_CONSENT_NOTICE_TEMPLATE || 'camp_consent_on_record',
  language: process.env.CAMP_CONSENT_TEMPLATE_LANGUAGE || 'en',
});

/** 'fmr' is the stored key for anyone other than the doctor who agrees for the camp; shown as "Others". */
export const CONSENT_ROLES = Object.freeze(['doctor', 'fmr', 'patient']);
export const CAMP_LEVEL_ROLES = Object.freeze(['doctor', 'fmr']);

/**
 * sent → agreed (tapped I agree, code shown) → verified (worker typed the code)
 *      ↘ declined                             paper = signed paper form, with a reason
 * on_record = the doctor's own yearly consent, given at an earlier camp of the same client
 */
export const CONSENT_STATUS = Object.freeze({
  SENT: 'sent',
  AGREED: 'agreed',
  VERIFIED: 'verified',
  DECLINED: 'declined',
  PAPER: 'paper',
  ON_RECORD: 'on_record',
  REPLACED: 'replaced',
});
export const CONSENT_DONE = new Set([CONSENT_STATUS.VERIFIED, CONSENT_STATUS.PAPER, CONSENT_STATUS.ON_RECORD]);

export const PAPER_REASONS = Object.freeze(['No phone', 'No WhatsApp', 'No network', 'Message not received']);
export const GENDERS = Object.freeze(['Female', 'Male', 'Other']);

export const MAX_CODE_ATTEMPTS = 5;
export const MAX_SENDS = 5;
export const RESEND_WAIT_MS = 30_000;
export const MAX_PATIENTS_PER_CAMP = 500;

/** Change the version whenever the wording changes: each consent keeps the version it was shown. */
export const CONSENT_TEXT_VERSION = '2026-12-draft-2';

const CAMP_TEXT = {
  en: [
    'You agree to this health camp being held at your clinic or hospital on the date shown.',
    'The healthcare worker will test only patients who give their own consent.',
    'Your name and mobile number are kept as a record of this consent.',
    'If you do not agree, tap "I do not agree". You can also withdraw later by telling the camp team.',
  ],
  hi: [
    'आप दिखाई गई तारीख को अपने क्लिनिक या अस्पताल में यह स्वास्थ्य शिविर लगाने की सहमति देते हैं।',
    'स्वास्थ्य कर्मी केवल उन्हीं मरीज़ों की जाँच करेंगे जो अपनी सहमति देंगे।',
    'इस सहमति के रिकॉर्ड के लिए आपका नाम और मोबाइल नंबर रखा जाएगा।',
    'सहमत न हों तो "मैं सहमत नहीं हूँ" दबाएँ। आप बाद में शिविर टीम को बताकर सहमति वापस भी ले सकते हैं।',
  ],
};

/** {company} is the camp's client: the yearly consent covers that client's camps only. */
const DOCTOR_TEXT = {
  en: [
    CAMP_TEXT.en[0],
    'Your consent also covers later health camps for {company} that you host in the next 12 months, so you are not asked again each time.',
    'You get a WhatsApp message for each of those camps, and can say no from it.',
    CAMP_TEXT.en[1],
    CAMP_TEXT.en[2],
    CAMP_TEXT.en[3],
  ],
  hi: [
    CAMP_TEXT.hi[0],
    'आपकी सहमति अगले 12 महीनों में {company} के लिए आपके यहाँ लगने वाले अन्य स्वास्थ्य शिविरों पर भी लागू होगी, ताकि आपसे हर बार न पूछा जाए।',
    'ऐसे हर शिविर के लिए आपको WhatsApp संदेश मिलेगा, और आप वहीं से मना कर सकते हैं।',
    CAMP_TEXT.hi[1],
    CAMP_TEXT.hi[2],
    CAMP_TEXT.hi[3],
  ],
};

export const CONSENT_TEXT = Object.freeze({
  doctor: DOCTOR_TEXT,
  fmr: CAMP_TEXT,
  patient: {
    en: [
      'You agree to a health test at this camp.',
      'Your age, gender, test values and this mobile number will be recorded and used for this camp and its records.',
      'The test is a screening. It does not replace advice from your doctor.',
      'Taking part is your choice. You can say no, or withdraw later by telling the camp team.',
    ],
    hi: [
      'आप इस शिविर में स्वास्थ्य जाँच के लिए सहमति देते हैं।',
      'आपकी उम्र, लिंग, जाँच के नतीजे और यह मोबाइल नंबर दर्ज किए जाएँगे और इस शिविर तथा इसके रिकॉर्ड के लिए उपयोग होंगे।',
      'यह केवल एक शुरुआती जाँच है। यह आपके डॉक्टर की सलाह की जगह नहीं लेती।',
      'भाग लेना आपकी इच्छा है। आप मना कर सकते हैं, या बाद में शिविर टीम को बताकर सहमति वापस ले सकते हैं।',
    ],
  },
});

/** Activity Form fields the HCW page already collects elsewhere, so they are not test values. */
export const NON_TEST_FIELD_KEYS = Object.freeze([
  'inGpsSelfie', 'outGpsSelfie', 'inTime', 'outTime', 'patientsCovered', 'patientsScreened', 'productCount',
  'consumablesUsed', 'remarks', 'age', 'gender', 'mobile',
]);
