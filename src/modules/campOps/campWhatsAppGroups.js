/** The numbers camps and client records hold, so the WhatsApp Centre can tell HCWs and clients apart. */
import { ClientOneMember } from '../clientOne/clientOne.model.js';
import { CampOpsCamp, CampOpsClient, CampOpsClientMaster } from './campOps.model.js';

const YEAR = 366 * 86_400_000;

export async function campNumbers(now = Date.now()) {
  const since = new Date(now - YEAR).toISOString().slice(0, 10);
  const [camps, clients, masters, members] = await Promise.all([
    CampOpsCamp.find({ isDeleted: false, campDate: { $gte: since } }).select('hcwContact fieldPersonPhone contactPersons'),
    CampOpsClient.find({ isDeleted: false }).select('phone'),
    CampOpsClientMaster.find({ isDeleted: false }).select('spocNumber'),
    ClientOneMember.find({ status: 'active' }).select('mobile'),
  ]);
  return {
    hcw: camps.map((c) => c.hcwContact),
    client: [
      ...camps.flatMap((c) => [c.fieldPersonPhone, ...(c.contactPersons || []).map((p) => p?.phone)]),
      ...clients.map((c) => c.phone),
      ...masters.map((m) => m.spocNumber),
      ...members.map((m) => m.mobile),
    ],
  };
}
