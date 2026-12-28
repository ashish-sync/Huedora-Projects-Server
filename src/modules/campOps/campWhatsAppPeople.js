/**
 * Which phone numbers belong to which programme, and which programmes someone may see.
 * WhatsApp Centre uses it so a chat is seen by the same people as the camps it is about.
 */
import { ClientOneMember } from '../clientOne/clientOne.model.js';
import { User } from '../users/user.model.js';
import { collectAssignmentsForEmails, resolveCampClientScope } from './campOps.clientAccess.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from './campOps.model.js';
import { campMatchesProgramAssignment, masterDivisionLabel, masterMethodLabel } from './clientMaster.programScope.js';
import { istTodayIso } from './istTime.js';

const DAY = 86_400_000;
/** A Health Care Worker belongs to a programme while they have a camp in it: this many days back, and all coming ones. */
export const HCW_DAYS = 30;
const CLIENT_DAYS = 366;

/**
 * Every number with its programme. Without a division and method it is the client's own number,
 * shared by all their programmes. `assigned` is the programmes an active user looks after.
 * @returns {Promise<{ people: Array<{ numbers: string[], programme: object }>, assigned: object[] }>}
 */
export async function programmePeople(now = new Date()) {
  const today = istTodayIso(now);
  const before = (days) => new Date(Date.parse(`${today}T00:00:00Z`) - days * DAY).toISOString().slice(0, 10);
  const [camps, clients, masters, members, users] = await Promise.all([
    CampOpsCamp.find({ isDeleted: false, campDate: { $gte: before(CLIENT_DAYS) } }).select('campDate clientId campaignType campaignName hcwContact fieldPersonPhone contactPersons'),
    CampOpsClient.find({ isDeleted: false }).select('phone'),
    CampOpsClientMaster.find({ isDeleted: false }).select('clientId programName drugTherapyName campName spocNumber assignedUserEmails'),
    ClientOneMember.find({ status: 'active' }).select('mobile clientId clientMasterId'),
    User.find({ isDeleted: false, isActive: true }).select('email'),
  ]);
  const ofMaster = (m) => ({ clientId: String(m.clientId || ''), campaignType: masterDivisionLabel(m), campaignName: masterMethodLabel(m) });
  const byMaster = new Map(masters.map((m) => [String(m._id), ofMaster(m)]));
  const hcwFrom = before(HCW_DAYS);
  const people = [
    ...camps.map((c) => ({
      numbers: [
        c.fieldPersonPhone, ...(c.contactPersons || []).map((p) => p?.phone),
        ...(String(c.campDate).slice(0, 10) >= hcwFrom ? [c.hcwContact] : []),
      ],
      programme: { clientId: String(c.clientId || ''), campaignType: c.campaignType || '', campaignName: c.campaignName || '' },
    })),
    ...clients.map((c) => ({ numbers: [c.phone], programme: { clientId: String(c._id) } })),
    ...masters.map((m) => ({ numbers: [m.spocNumber], programme: ofMaster(m) })),
    ...members.map((m) => ({ numbers: [m.mobile], programme: byMaster.get(String(m.clientMasterId)) || { clientId: String(m.clientId || '') } })),
  ];
  return { people, assigned: collectAssignmentsForEmails(masters, users.map((u) => u.email)).assignments };
}

/** Whether a number's programme is one of these assignments. */
export function isProgrammeIn(programme, assignments) {
  if (!programme?.clientId) return false;
  if (programme.campaignType || programme.campaignName) return assignments.some((a) => campMatchesProgramAssignment(programme, a));
  return assignments.some((a) => String(a.clientId).toLowerCase() === programme.clientId.toLowerCase());
}

/** Programmes this user may see, their own and their team's. Null = all. */
export const programmesFor = (user) => resolveCampClientScope(user);
