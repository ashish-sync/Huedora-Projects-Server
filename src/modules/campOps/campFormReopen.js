/**
 * Staff unlock an Activity Form the HCW already submitted, so it can be corrected and sent again.
 * Everything already filled in stays, and every reopening is kept on the camp with its reason.
 */
import { AppError } from '../../utils/helpers.js';
import { trimStr } from './campOps.helpers.js';
import { CampOpsExecutionInvite } from './campOps.model.js';
import { assignedAfter, canMintExecutionActivityLink, isExecutionInviteExpiredForCamp } from './campExecute.service.js';

const MIN_REASON = 5;
const MAX_REASON = 300;

/**
 * Saves the camp. The caller has checked that this person may edit the Execution stage.
 * @returns {Promise<{ sameLink: boolean }>} false when the HCW needs a newly copied link
 */
export async function reopenActivityForm(camp, { reason, actor = null, now = new Date() } = {}) {
  if (trimStr(camp.executorFormStatus) !== 'submitted') {
    throw new AppError('This Activity Form is not locked. Reload the camp to see its current state.', 409, 'FORM_NOT_SUBMITTED');
  }
  if (camp.lifecycleStage === 'financial' || trimStr(camp.status) === 'executed') {
    throw new AppError('This camp is already complete, so its Activity Form cannot be reopened. Correct the details in Camp One.', 400, 'VALIDATION_ERROR');
  }
  const why = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  if (why.length < MIN_REASON) throw new AppError(`Give a reason of at least ${MIN_REASON} characters`, 400, 'VALIDATION_ERROR');
  if (why.length > MAX_REASON) throw new AppError(`Keep the reason within ${MAX_REASON} characters`, 400, 'VALIDATION_ERROR');
  if (isExecutionInviteExpiredForCamp(camp)) {
    throw new AppError('The Activity Form closes 72 hours after the camp starts, so it cannot be reopened. Add the missing details in Camp One.', 410, 'LINK_EXPIRED');
  }
  if (!trimStr(camp.hcwName) && !trimStr(camp.hcwContactId) || !canMintExecutionActivityLink({ ...(camp.toObject ? camp.toObject() : camp), executorFormStatus: 'draft' })) {
    throw new AppError('Assign a Health Care Worker to this camp first', 400, 'VALIDATION_ERROR');
  }

  const invites = await CampOpsExecutionInvite.find({ campRefId: camp._id, status: { $in: ['PENDING', 'SUBMITTED'] } });
  const live = invites.find((invite) => invite.status === 'PENDING');
  const [latest, ...older] = invites
    .filter((invite) => invite.status === 'SUBMITTED')
    .sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
  // Someone else assigned after the form was sent: the earlier worker's link must stay closed.
  const sameLink = Boolean(latest) && !live && !assignedAfter(camp, latest.submittedAt || camp.executorSubmittedAt);

  // Links first: if saving the camp then fails, it still shows as submitted and can be reopened again.
  for (const invite of sameLink ? older : [latest, ...older].filter(Boolean)) {
    Object.assign(invite, { status: 'REVOKED', revokedAt: now.toISOString(), revokedReason: 'replaced' });
    await invite.save();
  }
  if (sameLink) {
    Object.assign(latest, { status: 'PENDING', submittedAt: null });
    await latest.save({ clearKeys: ['submittedAt'] });
  }

  camp.executorFormReopens = [
    ...(Array.isArray(camp.executorFormReopens) ? camp.executorFormReopens : []),
    { at: now.toISOString(), byId: actor?.id || null, byEmail: actor?.email || '', reason: why, submittedAt: camp.executorSubmittedAt || null },
  ];
  // 'draft', not blank: a camp begun on the older form stays on that form.
  camp.executorFormStatus = 'draft';
  camp.executorSubmittedAt = null;
  await camp.save({ clearKeys: ['executorSubmittedAt'] });
  return { sameLink };
}
