import { defineCollection } from '../../store/filedb.js';
import { softDelete } from '../common/counter.model.js';

export const CLIENT_MIS_COLLECTION = 'client_mis_schedules';
export const CLIENT_MIS_RUNS = 'client_mis_runs';

/** One MIS email for one client: what it covers, when it goes, who gets it and what it contains. */
export const ClientMisSchedule = defineCollection(CLIENT_MIS_COLLECTION, {
  ...softDelete,
  clientId: '',
  clientName: '',
  /** Client Master programme ids; empty means every programme of the client. */
  programIds: [],
  frequency: 'weekdays',
  /** 1 = Monday … 7 = Sunday. Used by "weekdays" (several) and "weekly" (one). */
  weekdays: [1, 2, 3, 4, 5, 6],
  dayOfMonth: 1,
  sendTime: '09:00',
  fromName: '',
  replyTo: '',
  useSpocEmails: true,
  extraTo: [],
  cc: [],
  subject: '',
  message: '',
  includeSummary: false,
  attachExcel: true,
  columns: [],
  whenEmpty: 'send',
  /** 'active' sends on its own; a new MIS starts paused. */
  status: 'paused',
  /** Only send times after this count: when it was turned on, or its timing changed. */
  startsAfter: null,
  activatedByEmail: '',
  /** The programmes without a SPOC that were last reported. */
  gapAlerted: 'none',
  lastTestAt: null,
  lastTestTo: '',
  createdBy: null,
  updatedBy: null,
});

/** One sending of one MIS. Created only by `createRun`, which sets every field. */
export const ClientMisRun = defineCollection(CLIENT_MIS_RUNS);
