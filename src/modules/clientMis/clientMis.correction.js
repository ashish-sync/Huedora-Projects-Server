/** Corrects a client MIS that was sent with a mistake, or to the wrong person. */
import { AppError } from '../../utils/helpers.js';
import { formatDateTime } from '../../utils/dateFormat.js';
import {
  auditEmail,
  checkCorrectable,
  checkSendingWorks,
  chosenWrong,
  markCorrected,
  queueDeleteRequest,
  queueIgnoreRequest,
  requireReason,
} from '../emailCenter/emailRecall.js';
import { ClientMisRun, ClientMisSchedule } from './clientMis.model.js';
import { isLiveSite } from './clientMis.runs.js';
import { startNow } from './clientMis.sender.js';
import { checkSettings, plain, recipientsNow } from './clientMis.service.js';

const invalid = (message) => new AppError(message, 400, 'VALIDATION_ERROR');

export const isMisEmail = (row) => row.triggerCode === 'client-mis' && Boolean(row.meta?.runId);

/** The sending this email belongs to, and who that part of the MIS goes to now. `now` is null when it no longer goes to anyone. */
async function load(delivery) {
  checkCorrectable(delivery);
  const run = await ClientMisRun.findOne({ _id: delivery.meta.runId });
  const entry = run?.emails.find((email) => String(email.deliveryId) === String(delivery._id));
  if (!entry) throw new AppError('This email is no longer in the sending history of its MIS', 404, 'NOT_FOUND');
  const schedule = await ClientMisSchedule.findOne({ _id: run.scheduleId, isDeleted: false });
  let now = null;
  let problem = schedule ? '' : 'This MIS was deleted, so a corrected one cannot be made.';
  if (schedule) {
    try {
      now = recipientsNow(await checkSettings(plain(schedule))).find((email) => email.key === entry.key) || null;
      if (!now) problem = 'This part of the MIS no longer goes to anyone, so a corrected one cannot be made.';
      else if (!schedule.lastTestAt) problem = 'The MIS was changed. Send yourself a test first, then come back here.';
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      problem = error.message;
    }
  }
  // On a practice site the real addresses are only on the run, never on the email.
  const refused = delivery.rejected || [];
  const reached = (list) => list.filter((email) => !refused.includes(email));
  return { run, entry, schedule, now, problem, to: reached(entry.to), cc: reached(entry.cc) };
}

export async function describeMisCorrection(delivery) {
  const { run, entry, now, problem, to, cc } = await load(delivery);
  return {
    kind: 'mis', to, cc, clientName: run.clientName, programmes: entry.programmes, practiceTo: run.practiceTo, now, problem,
  };
}

export async function correctMis(req, delivery) {
  const { mistake, wrong: chosen, resend } = req.body || {};
  const reason = requireReason(req.body?.reason);
  const { run, entry, schedule, now, problem, to, cc } = await load(delivery);
  await checkSendingWorks();
  if (!['content', 'recipient'].includes(mistake)) throw invalid('Choose what went wrong');
  const content = mistake === 'content';
  const people = [...to, ...cc];
  const peopleNow = now ? [...now.to, ...now.cc] : [];
  const wrong = content ? [] : chosenWrong(chosen, people);
  const makeNew = content || resend === true;
  if (makeNew && problem) throw invalid(problem);
  const stillOn = makeNew && wrong.find((email) => peopleNow.includes(email));
  if (stillOn) throw invalid(`${stillOn} is still on this MIS. Remove them from the MIS or Client Master first.`);
  const keep = people.filter((email) => !wrong.includes(email));
  if (makeNew && !content && peopleNow.every((email) => keep.includes(email))) {
    throw invalid('Everyone on this MIS already has it. Add the right person to the MIS or Client Master first.');
  }

  let heldUntil = null;
  let emails = 0;
  if (makeNew) {
    // Same camp dates as the wrong one, with what the camps say now.
    const made = await startNow(req, schedule, {
      kind: 'correction',
      idPart: `correct:${entry.key}`,
      onlyKey: entry.key,
      fields: {
        slotAt: run.slotAt,
        correctionOf: String(delivery._id),
        ...(content ? {
          correctionNote: `Correction: please ignore the MIS we sent on ${formatDateTime(delivery.sentAt)} and use this one instead.`,
          inReplyTo: delivery.providerMessageId,
        } : { skipPeople: keep }),
      },
    });
    if (!made.emails) throw invalid('The corrected MIS could not be made. Open Sending history to see why.');
    ({ heldUntil, emails } = made);
  }
  // People who had the wrong one and do not get the corrected one are told too.
  const others = content ? people.filter((email) => !peopleNow.includes(email)) : wrong;
  if (others.length) {
    const ask = content ? queueIgnoreRequest : queueDeleteRequest;
    const sent = await ask(delivery, { to: isLiveSite() ? others : [req.user.email], actor: req.user });
    if (sent.queued) emails += 1;
    heldUntil ||= sent.heldUntil;
  }
  await markCorrected(delivery, { reason, actor: req.user });
  await auditEmail('DELIVERY_CORRECT', delivery, {
    actor: req.user,
    requestMeta: { ip: req.ip, userAgent: req.headers?.['user-agent'] },
    reason,
    after: { mistake, emails },
  });
  return { emails, heldUntil };
}
