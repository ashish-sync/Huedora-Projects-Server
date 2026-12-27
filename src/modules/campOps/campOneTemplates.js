/**
 * The wording of Camp One messages 1 to 6, the HCW's day-before reminder, the combined versions
 * for people with two to four camps the next day, the messages for a cancelled camp or a replaced HCW, and
 * message 7 in its four versions. The same text, with samples for Meta, is in
 * docs/whatsapp-centre/04-messages-for-approval.md; a test keeps the two the same.
 */
import { messageBody } from './campMessageLayout.js';

const DR = 'Dr. ';
const ASK = 'If anything is incorrect, tap Ask coordinator.';

/** `linkButton`: Activity Form, or the feedback form in message 7. */
function template(name, { opening, details, closing, reply, linkButton = false, camps }) {
  const body = messageBody({ opening, details, closing, camps });
  return Object.freeze({
    name,
    language: 'en',
    body,
    paramCount: new Set(body.match(/\{\{\d+\}\}/g)).size,
    hasLinkButton: linkButton,
    replyButtons: reply ? [reply] : [],
  });
}

/** 7. To the contact person, after the camp. */
const feedback = (name, opening) => template(name, {
  opening: `Your camp has been completed${opening}`,
  details: [['Doctor', DR], 'Clinic Date', 'Booking ID'],
  closing: 'Please rate the service at this camp. It takes less than a minute.',
  linkButton: true,
});

/**
 * The combined messages have one template per number of camps: Meta allows no line breaks inside a value,
 * so each camp needs its own lines in the wording. More camps would pass WhatsApp's 1,024 characters.
 */
const dayBeforeList = (camps) => template(`camp_tomorrow_${camps}_camps`, {
  opening: `This is a reminder of your ${camps} camps tomorrow, {{3}}. Here are the details:`,
  details: [['Doctor Name', DR], 'Clinic Timing', 'Clinic Address', 'Contact Person', 'Contact Number'],
  closing: "If you cannot attend any of them, tap Cannot attend now and I'll inform your coordinator.",
  reply: 'Cannot attend',
  camps,
});
const hcwDetailsList = (camps) => template(`camp_hcw_details_${camps}_camps`, {
  opening: `Here are the details of the Health Care Workers for your ${camps} camps tomorrow, {{3}}:`,
  details: [['Doctor', DR], 'Camp Time', 'Location', 'HCW Name', 'HCW Number', 'Booking ID'],
  closing: ASK,
  reply: 'Ask coordinator',
  camps,
});

/** 'hcwDetailsList3' is about several camps; its single version is 'hcwDetails'. Until 27-12-2026 they had no number. */
export const isListKind = (kind) => /List\d?$/.test(kind);
export const singleKind = (kind) => kind.replace(/List\d?$/, '');

export const CAMP_ONE_TEMPLATES = Object.freeze({
  /** 1. To the contact person, after a booking. */
  received: template('camp_booking_received', {
    opening: 'Your camp booking has been received, and our team is working on the arrangements.\n\nHere are your booking details:',
    details: [['Doctor', DR], 'Clinic Date', 'Camp Time', 'Booking ID'],
    closing: `${ASK} I'll keep you updated right here as your booking progresses.`,
    reply: 'Ask coordinator',
  }),
  /** 2. To the contact person, when an HCW is assigned. */
  hcwAssigned: template('camp_hcw_assigned', {
    opening: "A Health Care Worker has been assigned to your camp. I'll share their name and contact number with you {{3}}.\n\nHere are your camp details:",
    details: [['Doctor', DR], 'Clinic Date', 'Camp Time', 'Booking ID'],
    closing: ASK,
    reply: 'Ask coordinator',
  }),
  /** 3. To the HCW, when assigned. */
  campAssigned: template('camp_new_assignment', {
    opening: 'A new camp has been assigned to you. Here are the details:',
    details: [
      'Programme', ['Doctor Name', DR], 'Clinic Date', 'Clinic Timing', 'Clinic Address', 'Expected Patients', 'Contact Person', 'Contact Number',
    ],
    closing: "Please fill in the Activity Form on the camp day. If you cannot attend, tap Cannot attend and I'll inform your coordinator.",
    linkButton: true,
    reply: 'Cannot attend',
  }),
  /** To the HCW, the day before. */
  dayBefore: template('camp_tomorrow', {
    opening: 'This is a reminder of your camp tomorrow. Here are the details:',
    details: [['Doctor Name', DR], 'Clinic Date', 'Clinic Timing', 'Clinic Address', 'Contact Person', 'Contact Number'],
    closing: "If you cannot attend, tap Cannot attend now and I'll inform your coordinator.",
    linkButton: true,
    reply: 'Cannot attend',
  }),
  /** The same, for an HCW with several camps the next day. */
  dayBeforeList2: dayBeforeList(2),
  dayBeforeList3: dayBeforeList(3),
  /** 4. To the contact person, the day before. */
  hcwDetails: template('camp_hcw_details', {
    opening: 'Here are the details of the Health Care Worker for your camp:',
    details: ['HCW Name', 'HCW Number', ['Doctor', DR], 'Clinic Date', 'Camp Time', 'Location', 'Booking ID'],
    closing: ASK,
    reply: 'Ask coordinator',
  }),
  /** The same, for a contact person with several camps the next day. */
  hcwDetailsList2: hcwDetailsList(2),
  hcwDetailsList3: hcwDetailsList(3),
  hcwDetailsList4: hcwDetailsList(4),
  /** 5. To the HCW, just before the start. */
  startSoon: template('camp_starting_soon', {
    opening: 'Your camp starts at {{3}} today. Here are the details:',
    details: [['Doctor Name', DR], 'Clinic Address', 'Contact Person', 'Contact Number'],
    closing: "When you reach the clinic, open the Activity Form and upload your In Selfie to start the camp. If you are running late, tap Running late and I'll inform your coordinator.",
    linkButton: true,
    reply: 'Running late',
  }),
  /** 6. To the HCW, when the Activity Form is still missing after the camp. */
  formPending: template('camp_form_pending', {
    opening: 'The Activity Form for your camp has not been submitted yet. Here are the details:',
    details: [['Doctor Name', DR], 'Clinic Date', 'Clinic Timing'],
    closing: 'Please open the form and submit it today.',
    linkButton: true,
    reply: 'Need help',
  }),
  /** 8A. To the contact person, when Tylo cancels or refuses the camp. */
  cancelledByTylo: template('camp_cancelled_by_tylo', {
    opening: 'We are sorry, but we have had to cancel your camp. Here are the details:',
    details: [['Doctor', DR], 'Clinic Date', 'Camp Time', 'Booking ID', 'Reason'],
    closing: "Please let the doctor's clinic know. To discuss a new date, tap Ask coordinator.",
    reply: 'Ask coordinator',
  }),
  /** 8B. To the contact person, when the client cancels. */
  cancelledByClient: template('camp_cancelled_by_client', {
    opening: 'Your camp has been cancelled, as requested by your team. Here are the details:',
    details: [['Doctor', DR], 'Clinic Date', 'Camp Time', 'Booking ID'],
    closing: 'If this is not correct, tap Ask coordinator.',
    reply: 'Ask coordinator',
  }),
  /** 8C. To the HCW, whoever cancels. */
  hcwCancelled: template('camp_cancelled_hcw', {
    opening: 'Your camp has been cancelled. Please do not travel to the clinic. Here are the details:',
    details: [['Doctor Name', DR], 'Clinic Date', 'Clinic Timing', 'Clinic Address'],
    closing: 'If you have a question, tap Need help.',
    reply: 'Need help',
  }),
  /** 8E. To the HCW who is no longer on the camp. */
  hcwReleased: template('camp_hcw_released', {
    opening: 'You are no longer assigned to this camp. Please do not travel to the clinic. Here are the details:',
    details: [['Doctor Name', DR], 'Clinic Date', 'Clinic Timing', 'Clinic Address'],
    closing: 'If you have a question, tap Need help.',
    reply: 'Need help',
  }),
  /** 7A. No problem, and on time. */
  feedbackSmooth: feedback('camp_feedback_smooth', ', and {{3}} people were screened. We hope everything went smoothly for you and the doctor.'),
  /** 7B. The HCW was late. */
  feedbackLate: feedback('camp_feedback_late', '. We know our Health Care Worker reached {{3}} minutes late, and we are sorry for the delay. We hope the rest of the camp went smoothly.'),
  /** 7C. A problem was recorded. */
  feedbackProblem: feedback('camp_feedback_problem', '. We know this camp did not go as planned, and we are sorry for the trouble. Your coordinator has been informed, and your feedback will help us put it right.'),
  /** 7 without a claim about how it went. */
  feedbackNeutral: feedback('camp_feedback_neutral', '.'),
});
