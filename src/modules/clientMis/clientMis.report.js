/** Builds the MIS a client receives: totals, the Excel file and the email around them. */
import { AppError } from '../../utils/helpers.js';
import { multiSheetBuffer } from '../../utils/excelExport.js';
import { MAX_CAMP_EXPORT_ROWS } from '../../utils/spreadsheetLimits.js';
import { CampOpsCamp } from '../campOps/campOps.model.js';
import { enrichCampsAssignedHcwForExport } from '../campOps/campAssignedHcwExport.js';
import { getCampExportColumns } from '../campOps/campExportFieldSchema.js';
import { closureForClient } from '../campOps/campOps.closure.js';
import { campFullExportRows, exportExecutionStatusLabel } from '../campOps/campFullExport.js';
import { campMatchesProgramAssignment } from '../campOps/clientMaster.programScope.js';
import { FONT, INK, MUTED_INK, RULE, emailHtml, escapeHtml, paragraphHtml } from '../emailCenter/emailLayout.js';
import { rangeLabel } from './clientMis.schedule.js';

/**
 * The standard MIS file, in the order clients receive it. An email is for one client, division and method and
 * says so in its heading, so those are not repeated on every row.
 */
export const DEFAULT_COLUMNS = [
  'campId', 'requestDate', 'doctorName', 'doctorCode',
  'campDate', 'startTime', 'endTime', 'campAddress', 'pincode', 'state', 'city', 'hq',
  'fieldPersonName', 'fieldPersonPhone', 'expectedPatients', 'hcwName', 'inTime', 'outTime', 'totalHours', 'extraHours',
  'executionStatus', 'cancellationReason', 'patientsCount', 'rxCount',
];
/** Added after the first column when one file holds several programmes, or its rows could not be told apart. */
const PROGRAMME_COLUMNS = ['campaignType', 'campaignName'];

/**
 * The only camp details a client may be sent. Payouts, revenue, contribution, chargeable status, HCW phone numbers and general
 * remarks are left out on purpose: anything not listed here is refused, not just hidden.
 */
const CLIENT_SAFE_COLUMNS = [
  ...DEFAULT_COLUMNS, 'clientName', ...PROGRAMME_COLUMNS, 'speciality', 'district', 'zone', 'cancelledByLabel', 'hcwCategory',
];

export const MIS_COLUMNS = (() => {
  const byKey = new Map(getCampExportColumns().map((column) => [column.key, column]));
  return CLIENT_SAFE_COLUMNS.map((key) => byKey.get(key)).filter(Boolean);
})();

export const PLACEHOLDERS = ['client', 'programme', 'period', 'date'];
export const DEFAULT_SUBJECT = '{{client}} | {{programme}} | Camp MIS | {{period}}';
export const DEFAULT_MESSAGE = [
  'Dear Team,',
  'Please find attached the Camp MIS report for {{period}} for your review and reference.',
  'The report provides an overview of camp operations and relevant performance metrics for the specified period. Kindly review the information for your operational insights.',
].join('\n\n');
/** Sent instead of the MIS message when the period has no camps, so it never points to a missing file. */
const NO_CAMPS_MESSAGE = 'Dear Team,\n\nThere were no camps for {{period}}. We will share the next Camp MIS report as scheduled.';
const FOOTER = 'This is an automated no-reply email powered by TYLO ONE.';

/** A client sees why a camp was cancelled or refused, never text typed by staff (on any camp). */
function withClientRemark(camp) {
  const status = exportExecutionStatusLabel(camp).replace('Camp Refused', 'Refused');
  if (!/cancelled|refused/i.test(status)) return { ...camp, cancellationReason: '' };
  const { reason, source } = closureForClient(camp, status);
  return { ...camp, cancellationReason: reason, cancellationSource: source, cancellationSourceOther: '' };
}

const sameId = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/** A client's camps this month, upcoming ones included. Read once: every email of the MIS is then cut from the same list. */
export async function loadMisCamps(clientId, { from, monthEnd }) {
  const found = await CampOpsCamp.find({ isDeleted: false, clientId, campDate: { $gte: from, $lte: monthEnd } });
  return found
    .map((camp) => (camp.toObject ? camp.toObject() : camp))
    // Checked again on every camp: another client's camp must never reach this email.
    .filter((camp) => sameId(camp.clientId, clientId) && camp.isDeleted !== true)
    .sort((a, b) => `${a.campDate} ${a.startTime || ''}`.localeCompare(`${b.campDate} ${b.startTime || ''}`));
}

/** Camps of these programmes, matched on client + division + method. Null means every camp of the client. */
export function campsOfProgrammes(camps, programmes, clientId) {
  if (!programmes) return camps;
  return camps.filter((camp) => programmes.some((p) => campMatchesProgramAssignment(camp, {
    clientId, programName: p.programName, campName: p.campName,
  })));
}

export const programmeName = (p) => [p.programName, p.campName].filter(Boolean).join(' – ');

export function programmesLabel(programmes) {
  return programmes ? [...new Set(programmes.map(programmeName))].join(', ') : 'All programmes';
}

const APPROVAL_PENDING = 'Approval Pending';

/** Rows for a client: as in Camp Download, but a request not approved yet must not read as a confirmed camp. */
function misRows(camps, columns) {
  const statusAt = columns.findIndex((column) => column.key === 'executionStatus');
  const rows = campFullExportRows(camps, columns);
  if (statusAt === -1) return rows;
  return rows.map((row, i) => (
    camps[i].status === 'pending_review' && row[statusAt] === 'Camp Scheduled'
      ? row.with(statusAt, APPROVAL_PENDING)
      : row
  ));
}

const TOTALS = [
  { label: 'Total camps' },
  { label: 'Executed', status: 'Camp Executed' },
  { label: 'Scheduled / update awaited', status: 'Camp Scheduled' },
  { label: APPROVAL_PENDING, status: APPROVAL_PENDING },
  { label: 'Cancelled by Client', status: 'Cancelled by Client' },
  { label: 'Cancelled by Tylo', status: 'Cancelled by Tylo' },
  { label: 'Cancelled', status: 'Cancelled', hideZero: true },
  { label: 'Refused', status: 'Camp Refused', hideZero: true },
];

function countTotals(camps) {
  const rows = misRows(camps, [{ key: 'executionStatus' }, { key: 'patientsCount' }]);
  const totals = TOTALS.map(({ label, status, hideZero }) => ({
    label,
    hideZero,
    value: status ? rows.filter(([rowStatus]) => rowStatus === status).length : rows.length,
  }));
  totals.push({ label: 'Patients screened', value: rows.reduce((sum, [, n]) => sum + (Number(n) || 0), 0) });
  return totals;
}

export function fillPlaceholders(text, values) {
  return String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => values[key] ?? match);
}

const CELL = `${FONT}padding:10px 0;border-bottom:1px solid ${RULE};font-size:14px;line-height:20px;color:${INK};`;

function summaryHtml(summary, asOf) {
  const head = (text, align) =>
    `<th align="${align}" style="${FONT}padding:0 0 8px;border-bottom:2px solid ${INK};font-size:13px;line-height:18px;font-weight:600;color:${MUTED_INK};">${escapeHtml(text)}</th>`;
  return [
    '<table width="100%" cellspacing="0" cellpadding="0" style="margin:26px 0 0;">',
    `<tr>${head('Summary', 'left')}${head(asOf, 'right')}</tr>`,
    ...summary.map((row) => [
      `<tr><td style="${CELL}">${escapeHtml(row.label)}</td>`,
      `<td align="right" style="${CELL}font-weight:600;">${row.value}</td>`,
      '</tr>',
    ].join('')),
    '</table>',
  ].join('');
}

function misHtml({ title, subtitle, message, summary, asOf, testNote }) {
  return emailHtml({
    title: escapeHtml(title),
    line: escapeHtml(subtitle),
    moduleName: 'Camp report',
    footer: FOOTER,
    body: [
      testNote ? paragraphHtml(escapeHtml(testNote), 'padding:10px 14px;background:#FFF3E3;font-size:13px;line-height:20px;') : '',
      message ? paragraphHtml(escapeHtml(message).replace(/\r\n|\r|\n/g, '<br />'), 'margin:0;') : '',
      summary ? summaryHtml(summary, asOf) : '',
    ].join(''),
  });
}

function emailText({ title, subtitle, message, summary, testNote }) {
  const line = (row) => `${row.label}: ${row.value}`;
  return [
    testNote,
    `${title}\n${subtitle}`,
    message,
    summary?.map(line).join('\n'),
    FOOTER,
  ].filter(Boolean).join('\n\n');
}

/**
 * @param {object} options
 * @param options.schedule MIS settings, already checked (saved or not)
 * @param options.client { _id, name }
 * @param options.programmes programmes to cover, or null for every camp of the client
 * @param options.range { from, to } camp dates
 * @param options.severalProgrammes true when the file mixes programmes
 * @param options.clientCamps the client's camps, from loadMisCamps
 */
export async function buildMis({ schedule, client, programmes, range, today, clientCamps, severalProgrammes = false, testNote = '' }) {
  const camps = campsOfProgrammes(clientCamps, programmes, client._id);
  if (camps.length > MAX_CAMP_EXPORT_ROWS) {
    throw new AppError(
      `This MIS has ${camps.length} camps, over the limit of ${MAX_CAMP_EXPORT_ROWS}. Choose fewer programmes.`,
      400,
      'MIS_TOO_LARGE',
    );
  }
  const summary = countTotals(camps).filter((row) => !row.hideZero || row.value);

  const periodLabel = rangeLabel(range);
  const programmeLabel = programmesLabel(programmes);
  // Totals include upcoming camps, so they are dated by the day they were counted.
  const asOf = `As of ${rangeLabel({ from: today, to: today })}`;
  const fileScope = programmes && !programmeLabel.includes(', ') ? ` ${programmeLabel}` : '';
  const values = {
    client: client.name,
    programme: programmeLabel,
    period: periodLabel,
    date: rangeLabel({ from: today, to: today }),
  };

  const keys = severalProgrammes
    ? [...new Set([schedule.columns[0], ...PROGRAMME_COLUMNS, ...schedule.columns])]
    : schedule.columns;
  const columns = keys
    .map((key) => MIS_COLUMNS.find((column) => column.key === key))
    .filter(Boolean);
  const needsHcw = columns.some((column) => column.key === 'hcwName' || column.key === 'hcwCategory');
  const headers = columns.map((column) => column.label);
  const detailed = needsHcw ? await enrichCampsAssignedHcwForExport(camps) : camps;
  // The current name from Client Master, also for camps saved without one or under an older name.
  const rows = misRows(detailed.map((camp) => withClientRemark({ ...camp, clientName: client.name })), columns);

  const attachments = [];
  if (schedule.attachExcel && camps.length) {
    attachments.push({
      filename: `${client.name}${fileScope} Camp MIS ${periodLabel}.xlsx`
        .replace(/[^\p{L}\p{N}.\- ]+/gu, ' ')
        .replace(/\s+/g, ' '),
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      content: multiSheetBuffer([
        { name: 'Camps', headers, rows },
        {
          name: 'Summary',
          headers: ['Summary', asOf],
          rows: [...summary.map((row) => [row.label, row.value]), ['Programmes', programmeLabel]],
          colWidths: [30, 26],
        },
      ]),
    });
  }

  const view = {
    title: `${client.name} Camp MIS`,
    subtitle: `${periodLabel} | ${programmeLabel}`,
    message: fillPlaceholders(camps.length ? schedule.message : NO_CAMPS_MESSAGE, values).trim(),
    summary: schedule.includeSummary && camps.length ? summary : null,
    asOf,
    testNote,
  };
  return {
    subject: fillPlaceholders(schedule.subject, values).replace(/\s+/g, ' ').trim(),
    html: misHtml(view),
    text: emailText(view),
    attachments,
    periodLabel,
    campCount: camps.length,
    headers,
    sampleRows: rows.slice(0, 5),
  };
}
