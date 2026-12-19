/**
 * Changing the email a person signs in with. Records point at the person's id, with one
 * exception: Client Master lists assigned staff by email, and that decides which camps
 * they see, so those lists move with them.
 */
import { env } from '../../config/env.js';
import { AppError } from '../../utils/helpers.js';
import { normalizeEmail } from '../../utils/identityNormalize.js';
import { parseAssignedUserEmails } from '../campOps/campOps.clientAccess.js';
import { CampOpsClientMaster } from '../campOps/campOps.model.js';

/** Accounts the server finds by their email at start-up; it would create a second one if the email changed. */
function systemAccountEmails() {
  return [
    env.bootstrapAdminEmail,
    process.env.WHATSAPP_SERVICE_USER_EMAIL || 'whatsapp-bot@huedoraconnect.com',
    process.env.EMAIL_SERVICE_USER_EMAIL || 'email-bot@huedoraconnect.com',
  ].map(normalizeEmail).filter(Boolean);
}

export function assertEmailMayChange(email) {
  if (systemAccountEmails().includes(normalizeEmail(email))) {
    throw new AppError(
      'This account is set up in the server settings, so its email cannot be changed here',
      400,
      'EMAIL_LOCKED',
    );
  }
}

/** Replaces one email with another in every Client Master assignment list. Each change is added to `moved` so it can be undone. */
async function moveClientAssignments(from, to, moved) {
  const [oldEmail, newEmail] = [normalizeEmail(from), normalizeEmail(to)];
  if (!oldEmail || !newEmail || oldEmail === newEmail) return;
  for (const row of await CampOpsClientMaster.find({})) {
    const emails = parseAssignedUserEmails(row.assignedUserEmails);
    if (!emails.includes(oldEmail)) continue;
    moved.push({ row, emails });
    row.assignedUserEmails = [...new Set(emails.map((email) => (email === oldEmail ? newEmail : email)))];
    await row.save();
  }
}

/** Saves the person with their new email and moves their client assignments; undoes the move if the save fails. */
export async function saveWithNewEmail(user, from) {
  const moved = [];
  try {
    await moveClientAssignments(from, user.email, moved);
    await user.save();
  } catch (error) {
    for (const { row, emails } of moved) {
      row.assignedUserEmails = emails;
      await row.save().catch((undoError) => {
        console.error('[users] client assignment not restored:', undoError?.message || undoError);
      });
    }
    throw error;
  }
}
