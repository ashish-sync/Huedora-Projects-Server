/**
 * Digital consent routes.
 *  - campConsentRoutes: public page for the doctor, other person or patient (/camp-consent/:token)
 *  - registerFieldConsentRoutes: the healthcare worker's side, on the Activity Link router
 */
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { discardRequestUploads } from '../../storage/uploadLifecycle.js';
import { asyncHandler, AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { storePatientReport } from './patientReportFile.js';
import { hashExecutionToken } from './campExecute.service.js';
import {
  addPatient,
  assertReportAllowed,
  answerConsent,
  markPaperConsent,
  openConsent,
  removePatient,
  removePatientReport,
  requestCampConsent,
  resendConsent,
  savePatientReport,
  savePatientTests,
  syncPatientCount,
  verifyConsent,
  withdrawConsent,
} from './campConsent.service.js';

function limiter(max, keyGenerator) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator,
    message: { error: { message: 'Too many requests. Try again later.', code: 'RATE_LIMIT' } },
  });
}

// Many phones at one camp can share an internet address, so each link also has its own limit.
const byAddress = limiter(600, (req) => req.ip || 'unknown');
const byLink = (max) => limiter(max, (req) => hashExecutionToken(req.params.token) || 'invalid');

/** Activity Log entry: which step happened, never a phone number, code or test value. */
export function auditConsent(req, camp, action, details = {}) {
  return writeAudit({
    action: `camp_ops.${action}`,
    entityType: 'camp_ops_camp',
    entityId: camp._id,
    after: { campId: camp.campId, ...details },
    actorEmail: req.user?.email || 'executor-link',
    ...(req.user ? { actorId: req.user._id } : { actorType: 'SYSTEM' }),
    requestId: req.correlationId,
  });
}

export const campConsentRoutes = Router();
const publicLimit = byLink(40);

campConsentRoutes.get('/:token', byAddress, publicLimit, asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ data: await openConsent(req.params.token) });
}));

campConsentRoutes.post('/:token/answer', byAddress, publicLimit, asyncHandler(async (req, res) => {
  const agree = req.body?.agree === true;
  const { consent, camp, view } = await answerConsent(req.params.token, agree, {
    ip: req.ip, userAgent: req.get('user-agent'),
  });
  await auditConsent(req, camp, agree ? 'consent_agreed' : 'consent_declined', { role: consent.role });
  res.set('Cache-Control', 'no-store');
  res.json({ data: view });
}));

/** Doctor: stop using my consent for later camps. */
campConsentRoutes.post('/:token/withdraw', byAddress, publicLimit, asyncHandler(async (req, res) => {
  const { consent, camp, view } = await withdrawConsent(req.params.token);
  await auditConsent(req, camp, 'consent_withdrawn', { role: consent.role });
  res.set('Cache-Control', 'no-store');
  res.json({ data: view });
}));

/**
 * @param {Router} router the Activity Link router
 * @param {{ loadEditable: Function, respond: Function }} helpers from campExecute.routes.js
 */
export function registerFieldConsentRoutes(router, { loadEditable, respond, receiveReport }) {
  const workerLimit = byLink(1500);
  const step = (action, run) => [byAddress, workerLimit, asyncHandler(async (req, res) => {
    const { invite, camp } = await loadEditable(req.params.token);
    const details = await run(req, camp);
    await auditConsent(req, camp, action, details);
    await respond(res, invite, camp);
  })];
  // The form checks this while it waits for someone to answer their link; nothing is changed or logged.
  router.get('/:token/consents', byAddress, workerLimit, asyncHandler(async (req, res) => {
    const { invite, camp } = await loadEditable(req.params.token);
    await respond(res, invite, camp);
  }));

  const consentDetails = (consent) => ({ role: consent.role, status: consent.status, ...(consent.paperReason ? { paperReason: consent.paperReason } : {}) });

  router.post('/:token/consents', ...step('consent_request', async (req, camp) => consentDetails(await requestCampConsent(camp, req.body))));
  router.post('/:token/consents/:id/resend', ...step('consent_resend', async (req, camp) => consentDetails(await resendConsent(camp, req.params.id))));
  router.post('/:token/consents/:id/verify', ...step('consent_verify', async (req, camp) => consentDetails(await verifyConsent(camp, req.params.id, req.body?.code))));
  router.post('/:token/consents/:id/paper', ...step('consent_paper', async (req, camp) => consentDetails(await markPaperConsent(camp, req.params.id, req.body?.reason))));
  router.post('/:token/patients', ...step('patient_add', async (req, camp) => ({ patient: (await addPatient(camp, req.body)).serial })));
  router.put('/:token/patients/:id/tests', ...step('patient_tests', async (req, camp) => {
    const patient = await savePatientTests(camp, req.params.id, req.body?.values);
    const patientsScreened = await syncPatientCount(camp);
    await camp.save();
    return { patient: patient.serial, patientsScreened };
  }));
  // Photo or PDF of the patient's test report. The file name is dropped: it may hold the patient's name.
  const checkReport = asyncHandler(async (req, _res, next) => {
    const { camp } = await loadEditable(req.params.token);
    await assertReportAllowed(camp, req.params.id);
    next();
  });
  router.post('/:token/patients/:id/report', byAddress, workerLimit, checkReport, ...receiveReport, asyncHandler(async (req, res) => {
    try {
      const { invite, camp } = await loadEditable(req.params.token);
      if (!req.file) throw new AppError('Choose a photo or PDF of the test report', 400, 'VALIDATION_ERROR');
      const patient = await savePatientReport(camp, req.params.id, await storePatientReport(req.file));
      await auditConsent(req, camp, 'patient_report', { patient: patient.serial });
      await respond(res, invite, camp);
    } catch (err) {
      if (!res.headersSent) await discardRequestUploads(req, { force: true });
      throw err;
    }
  }));
  router.delete('/:token/patients/:id/report', ...step('patient_report_remove', async (req, camp) => ({ patient: (await removePatientReport(camp, req.params.id)).serial })));
  router.delete('/:token/patients/:id', ...step('patient_remove', async (req, camp) => {
    const patient = await removePatient(camp, req.params.id);
    const patientsScreened = await syncPatientCount(camp);
    await camp.save();
    return { patient: patient.serial, patientsScreened };
  }));
}
