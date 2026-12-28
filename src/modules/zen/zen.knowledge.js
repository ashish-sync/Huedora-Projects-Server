/**
 * Zen's how-to library: short, accurate guides to TYLO ONE screens and workflows.
 *
 * Zen picks the two or three guides that best fit a question (no AI needed to choose them) and
 * adds only those to the AI request, so answers follow the real steps and screen names without
 * sending the whole library every time. When the AI is busy, a how-to question is answered from
 * the best guide directly.
 *
 * Contains no live data and no personal data: only how the app works.
 *
 * KEEP THIS UP TO DATE. When you add or change a screen, add or edit its guide here, and give a new
 * module a line in ZEN_MODULE_GUIDANCE (zen.prompt.js). zen.knowledge.test.js fails when a module
 * has no guide, and, on a computer with the client folder alongside, when a client screen has no
 * description for Zen.
 *
 * Each guide: id, module (as in ZEN_MODULE_GUIDANCE), title, words (other ways people ask),
 * text (plain sentences or "• " steps, under about 700 characters).
 */

export const ZEN_GUIDES = Object.freeze([
  // ---- Home and the dashboard
  {
    id: 'home-overview',
    module: 'Home',
    title: 'What the Home page shows',
    words: 'homepage dashboard start landing first page camp pipeline schedule sticky notes buzz box welcome metrics',
    text: 'Home is the first page after sign-in. It shows your welcome metrics with a date range, the Camp Pipeline (Request, Assignment, Execution and Financial counts; click a count to open those camps), the Camp Schedule for today, tomorrow and later this month, Sticky Notes for your own reminders, and Buzz Box, where the team posts updates, polls, emoji, stickers and GIFs. The left menu opens every module you have access to.',
  },
  {
    id: 'ops-dashboard',
    module: 'Tracking Dashboard',
    title: 'Operations Dashboard',
    words: 'operations dashboard tracking business overview trend previous period comparison module review kpi',
    text: 'The Operations Dashboard (Dashboard in the menu, /dashboard) gives a business overview for a date range: camp activity with a trend chart compared with the previous period, and a module review with links into each module, uploads, the activity log and your inbox. Filters sit on one row at the top. If it is blank, you may not have dashboard access, or there is no data in the chosen dates; widen the range.',
  },
  {
    id: 'search-filters-export',
    module: 'Workspace',
    title: 'Search, filters and Excel export',
    words: 'search find filter export download excel xlsx csv columns advanced export template global search ctrl k',
    text: 'Use the search box at the top (Ctrl K) to find camps, clients, assets and documents. Most lists use the standard list table: filters above the table, a date range, page controls at the bottom, and row actions in the three-dot Actions menu. Export buttons download Excel; Advanced export lets you choose and order columns and save the choice as a template.',
  },
  {
    id: 'notifications',
    module: 'Notifications',
    title: 'Approvals and updates waiting for you',
    words: 'notifications bell inbox approvals pending approval updates alerts review waiting for me',
    text: 'The bell at the top opens Notifications: approvals and reviews that need your action, plus updates. Open an item to go straight to the record, for example a camp waiting for approval or a billing document waiting for an approver. Zen can also tell you what is waiting for you if you ask "what is waiting for me?".',
  },
  {
    id: 'sign-in-help',
    module: 'Workspace',
    title: 'Signing in, passwords and lockout',
    words: 'login sign in password forgot reset locked lockout account blocked otp change password',
    text: 'Use Forgot Password on the sign-in page to get a reset link by email. After 5 wrong passwords an account is locked for 15 minutes; wait, then sign in again. An admin can change a person’s sign-in email in Access Control. Zen never asks for or handles passwords.',
  },

  // ---- Camp One
  {
    id: 'camp-lifecycle',
    module: 'Camp One',
    title: 'Camp stages from request to payout',
    words: 'camp lifecycle stages flow process workflow request assignment execution financial status meaning',
    text: 'Every camp moves through four stages in Camp One → Manage Camps:\n• Request: review and Confirm (or Refuse with a reason). Review Pending means complete and within about 6 working hours; Review Overdue means older; Info Requested means details are missing.\n• Assignment: assign an HCW (Unassigned until then), or raise a hiring request.\n• Execution: Planned, then Executed once Chargeable Status, In Time and Attire are filled; Mark Complete when all evidence is in. Cancelled by Tylo or by Client also end here.\n• Financial: Confirm Payment (or Hold), then an Admin submits it to Finance One, where it is paid from the Payout Queue.',
  },
  {
    id: 'camp-create',
    module: 'Camp One',
    title: 'Create camps',
    words: 'create add new camp manual paste email upload spreadsheet import bulk camp request form',
    text: 'Ways to create camps:\n• One camp: Camp One → Manage Camps, Request stage, + New Camp.\n• Many camps: Create Camps → Manual Paste (choose Client, Division / Therapy and Method, paste, preview, create; only Doctor Name, 6-digit PIN, Camp Date and Start Time are required at first), Email (sync the inbox and extract), or Camp Upload (download the sample, upload CSV or Excel, preview, import).\n• Clients can use the programme request form link from their Client Master.\nCamps created by paste are often incomplete; fill the rest in Manage Camps before approving.',
  },
  {
    id: 'camp-approve',
    module: 'Camp One',
    title: 'Approve or refuse a camp request',
    words: 'approve confirm refuse reject review pending overdue info requested cannot approve blockers',
    text: '• Open Camp One → Manage Camps, Request stage, and filter by Review Pending or Review Overdue.\n• Open the camp, fix any missing fields (doctor, dates, times, address, PIN, HQ, expected patients, one contact with a 10-digit number), then Confirm. It moves to Assignment as Unassigned.\n• To refuse, choose Refuse and give a reason. Approve Selected / Refuse Selected work on several camps.\nIf Confirm is blocked, a field is missing or the PIN is not in Master One → PIN Geography.',
  },
  {
    id: 'camp-assign',
    module: 'Camp One',
    title: 'Assign a Health Care Worker (HCW)',
    words: 'assign hcw health care worker technician resource allocate unassigned hiring request change hcw gap 30 minutes',
    text: '• Open Manage Camps, Assignment stage, filter Unassigned.\n• On the row choose Assign (or Change HCW), pick the person from the Contact Directory (category, name and contact), and confirm. The camp moves to Execution as Planned.\n• No one available? Use the hiring action to raise a Hiring Request in Request One; the camp shows Hiring Requested.\nThe same HCW should have at least 30 minutes between camps on one day; an override may need the reporting manager’s approval in Notifications.',
  },
  {
    id: 'camp-execute',
    module: 'Camp One',
    title: 'Execute a camp and Mark Complete',
    words: 'execute execution mark complete df pf doctor form patient form selfie gps in time out time attire consumables kms evidence cannot mark complete executor link',
    text: '• Open Manage Camps, Execution stage, and edit the camp, or the HCW uses the camp execute link on their phone (camera and location allowed).\n• Fill Chargeable Status, In Time, Out Time, Attire, travelled kms, patients screened and product count; upload the Doctor Form (DF) and Patient Form (PF); add GPS selfies and consumable usage.\n• With Digital Consent on (Client Master), the HCW link also records doctor and patient consent and test values. A doctor’s consent lasts 12 months per client.\n• Choose Mark Complete. The camp moves to Financial.\nMark Complete stays blocked until every one of those is filled.',
  },
  {
    id: 'camp-cancel',
    module: 'Camp One',
    title: 'Cancel a camp',
    words: 'cancel cancelled called off dropped cancelled by client cancelled by tylo reason',
    text: 'Cancel in the Execution stage: choose Cancelled by Client or Cancelled by Tylo and give the reason. The cancellation date, time and source are recorded and appear in the camp export. A camp can only be Refused (not cancelled) while it is in Request or Assignment.',
  },
  {
    id: 'camp-finance',
    module: 'Camp One',
    title: 'Confirm payment and submit to Finance One',
    words: 'confirm payment hold unhold submit to finance payout financial stage pending confirmation payment done locked',
    text: '• Open Manage Camps, Financial stage, and check the revenue and payout amounts.\n• Make sure the HCW or service provider has bank and PAN details in the Contact Directory.\n• Confirm Payment (needs Finance write access). Hold, with a remark, pauses it; Unhold with a remark.\n• An Admin or Super Admin then chooses Submit to Finance One; payment is made from Finance One → Payout Queue.\nAfter Payment Confirmed, only admins can change the camp; Payment Done locks it.',
  },
  {
    id: 'camp-export-recovery',
    module: 'Camp One',
    title: 'Export, download and restore camps',
    words: 'bring back undo delete undelete recover export download camp excel report deleted restore recovery soft deleted duplicate camp id',
    text: 'Create Camps → Camp Download exports camps for a date range as Excel or CSV, with quick or advanced export. Camp Recovery searches, exports and restores camps that were deleted. Each Camp ID belongs to one camp only; a duplicate warning means the same doctor, date, PIN and method already exist.',
  },
  {
    id: 'camp-programme-form',
    module: 'Camp One',
    title: 'Client programme request form link',
    words: 'public link request form client form token share link programme form c link',
    text: 'Each client programme in Master One → Client Master has its own request form link. Share it with the client; they fill doctor, dates, times, address, PIN, contacts, HQ and expected patients without signing in. Client, Division and Method are fixed by the link, and each form creates a camp in the Request stage.',
  },

  // ---- Sab Theek
  {
    id: 'sab-theek',
    module: 'Sab Theek',
    title: 'Sab Theek camp monitoring',
    words: 'sab theek monitoring attendance late on time awaiting investigate selfie missing gps mismatch punctuality consistent variable irregular export register',
    text: 'Sab Theek shows today’s camps that have an HCW: attendance (On Time, Late, Awaiting, Investigate), in-time selfie (uploaded, awaiting, missing) and exceptions (GPS Mismatch, GPS Unavailable, Irregular Punctuality, Missing In Selfie). Punctuality ratings are Consistent, Variable and Irregular. Filter by date range, open a camp from its row, and export the monitoring register to Excel for any range.',
  },

  {
    id: 'camp-ask-zen',
    module: 'Sab Theek',
    title: 'What you can ask Zen about camps',
    words: 'zen camp intelligence attention risk live insights compare weather assistant ask brief glance',
    text: 'When Zen opens it shows camps today, HCWs reached, camps needing attention and tomorrow’s camps with no HCW; tap a figure to see the camps. You can also ask:\n• Which camps need attention? (each with the reason and what to do next)\n• Show today’s camps live, or Which HCWs have not reached yet?\n• How are our camps doing this month? (compared with the same days last month)\n• Which camps have weather risk?\nAdd a client, city or dates to narrow it. You see only the camps you have access to, and Zen never changes anything. Clients can ask the same about their own camps in Client One and on WhatsApp.',
  },

  // ---- Finance One
  {
    id: 'finance-billing',
    module: 'Finance One',
    title: 'Create and approve a billing document',
    words: 'invoice tax invoice proforma quotation purchase order po bill of supply delivery challan credit note debit note billing center create approve number',
    text: '• Finance One → Billing Center, choose the document type (Quotation, Purchase Order, Proforma, Tax Invoice, Bill of Supply, Delivery Challan, Credit Note, Debit Note).\n• Fill parties, lines, tax and terms; it saves as Draft automatically.\n• Request Approval. An Admin, Operations Head or Senior Manager approves it.\n• On approval it is Issued: the official number and the document date come from the approval day. Reject sends it back to Draft.\nOpen a document by its number to preview, download or print it.',
  },
  {
    id: 'finance-payout-queue',
    module: 'Finance One',
    title: 'Pay from the Payout Queue',
    words: 'payout queue pay settle camp payout vendor bill reimbursement utr transaction payment date paid amount bank proof',
    text: 'Finance One → Payout Queue lists everything waiting to be paid: camp payouts submitted from Camp One, approved vendor bills and reimbursements. Filter by type and From / To dates, use the page controls, select an amount to pay, and enter Paid Amount, Payment Date and Transaction ID / UTR. Bank proof and PAN card can be viewed from the row. Export downloads the complete list to Excel.',
  },
  {
    id: 'finance-payee-ledger',
    module: 'Finance One',
    title: 'Payee Ledger: payment history by PAN',
    words: 'payee ledger payment history pan paid to person how much paid balance',
    text: 'Finance One → Payee Ledger shows payment history grouped by PAN, so you can see what each payee was paid across camps, bills and reimbursements, with totals beside the title. Use Show more to load further rows.',
  },
  {
    id: 'finance-vendor-bills',
    module: 'Finance One',
    title: 'Vendor bills',
    words: 'vendor bill supplier bill expense draft submitted verification verified approved paid rejected attach document',
    text: '• Finance One → Vendor Bills → create a bill: choose the vendor, bill number and date, amounts and expense category, and attach the vendor document (PDF or image).\n• It moves Draft → Submitted → Under verification → Verified → Approved → Paid (or Rejected / Cancelled). You can edit only while it is Draft or Rejected.\n• Approved bills appear in the Payout Queue for payment.',
  },
  {
    id: 'finance-organisation',
    module: 'Finance One',
    title: 'Organisation details on documents',
    words: 'organisation letterhead logo bank details gstin signature company details on invoice',
    text: 'Finance One → Organisation holds the company identity, tax, bank, digital signature, logo and colours used on documents. Admins and Operations Head, Senior Manager or Manager with Finance write access can edit it. Issued documents keep the details from the day they were issued.',
  },

  // ---- Master One
  {
    id: 'master-client',
    module: 'Master One',
    title: 'Client Master and programmes',
    words: 'client master add client programme program configuration spoc rates commercial camp terms device type client one access',
    text: 'Master One → Client Master holds each client and its programmes in six sections: Client Information, Billing & Tax, Program Configuration (division, method and device type), SPOC & Communication, Commercial Configuration (rates) and Camp Terms. It also holds the programme request form link and Client One access. Camp One uses these programmes when camps are created.',
  },
  {
    id: 'master-contacts',
    module: 'Master One',
    title: 'Contact Directory (HCWs, resources, clients)',
    words: 'contact directory hcw health care worker add contact service provider individual full time phone 10 digits kyc pan bank documents delete contact',
    text: 'Master One → Contact Directory holds HCWs, resources and client contacts. Add or edit in the drawer: Identity & Contact, Location, Credentials, Documents and, for service providers, Employee Details. Phone numbers are saved as 10 digits. HCWs need bank and PAN details before their camps can be paid. An Individual or Full-Time HCW cannot also sit under a service provider agency. Only a Super Admin can delete, with a reason.',
  },
  {
    id: 'master-other',
    module: 'Master One',
    title: 'Products, vendors, PIN codes and other masters',
    words: 'product master vendor master pin code geography expense category picklist sample format import excel expiry applicable',
    text: 'Master One also holds Products (Consumables can be marked Expiry Applicable), Vendors (documents uploaded as PDF), Expense Categories, PIN Geography (state, district and PIN codes) and document templates and signatures. Most masters have an Excel toolbar: download the sample format, import with a preview, or download the list. A camp PIN error means the PIN is missing from PIN Geography.',
  },

  // ---- Request One
  {
    id: 'request-one',
    module: 'Request One',
    title: 'Raise and approve a request',
    words: 'request raise new request repair service goods issuance hiring training reimbursement approve reject ticket',
    text: '• Request One → New Request, choose the type: Repair & Service (link the asset), Goods Issuance (Fresh Dispatch, Inter Transfer, Recall / Pickup), Training, Hiring, Finance One reimbursement, Master One (add a master record) or Other.\n• Fill the fields for that type and Submit.\n• Your reporting manager is told and Approves or Rejects it with remarks; any manager above them can too. Hiring is assigned by the hiring team instead; statuses are Requested, Approved, Rejected, Cancelled and Completed.\nHiring requests raised from Camp One appear here too.',
  },

  // ---- Movement One
  {
    id: 'movement-stock',
    module: 'Movement One',
    title: 'Goods receipts, issues and stock',
    words: 'goods receipt inward goods issue outward dispatch stock balance usage output pod delivered rto packed edit delete receipt',
    text: '• Goods Receipt (Inward): add the vendor or source, product lines and quantities (batch, expiry or serial as needed) to increase stock.\n• Goods Issue (Outward): choose the destination and lines; move it through Open, Packed and POD Booked to Delivered, RTO or Closed.\n• Usage records used and wasted items; Output shows stock held by each HCW.\nEdit and Delete are in each row’s three-dot menu. A receipt cannot be reduced below what has already been issued from it.',
  },

  // ---- Asset One, Document One, Verification One
  {
    id: 'asset-one',
    module: 'Asset One',
    title: 'Register and move a device',
    words: 'asset device register add serial custody transfer status repair retired lifecycle agreement signed',
    text: '• Asset One → add a device with its product type and category, display name, purchase month and amount, ownership, Asset Status and custody.\n• Open a device to change its status or custody; every change is kept in its history.\n• Link its agreement in Document One and check it in Verification One.\nA duplicate serial number means the device already exists; products are added in Master One.',
  },
  {
    id: 'document-one',
    module: 'Document One',
    title: 'Prepare and send an agreement',
    words: 'agreement mou lease letter certificate training certificate send sign signature signed declined template',
    text: '• Document One → New, choose the type (Lease, Temporary ownership, Letter or Other) and template, link the parties (and devices for a lease), fill the terms and Save.\n• Send it; the recipient signs from their link.\n• Track Draft → Sent → Partially signed → Completed → Active (or Declined, Terminated).\nTemplates and signatures are kept in Master One. Only a Super Admin can delete a document.',
  },
  {
    id: 'verification-one',
    module: 'Verification One',
    title: 'Device verification',
    words: 'verification verify device check custodian safe caution danger self verification link photo gps due twice month',
    text: 'Verification One checks twice a month that each device is still with its custodian, by a manual check or a self-verification link (photo and GPS from the custodian’s phone). Safe means both checks are done, Caution means one is done or one is due, Danger means none for a month or more. Open a record to see the photo, location and history; verifications can be edited or deleted from the Actions menu.',
  },

  // ---- Admin modules
  {
    id: 'access-control',
    module: 'Roles & Permissions',
    title: 'Give someone access, or change their role',
    words: 'access control user add user role permission system role admin super admin deactivate inactive shift sign in email cannot see module',
    text: '• Access Control → Role & Permission Master: enter the person’s email and name, assign roles, and set the System Role (User, Admin or Super Admin) carefully.\n• Set their shift there too (used by Break Monitoring), change their sign-in email, or switch them to inactive when they leave.\n• Roles decide read, write and approve access per module; changes apply without signing out.\nEach module has its own levels: nothing ticked means no access, Request lets them ask through Request One without opening the module, View is read only, and Edit adds changing records. Deleting stays with Super Admins.\nIf someone cannot see a module, they do not have View for it.',
  },
  {
    id: 'activity-log',
    module: 'Activity Log',
    title: 'Who changed what (Activity Log)',
    words: 'audit trail activity log history who changed deleted when changes',
    text: 'Activity Log (Audit Trail) shows who changed what and when, across modules, with filters for module, type of change (creation, modification, status change, approval, cancellation, financial, stock movement) and importance.',
  },
  {
    id: 'imports',
    module: 'Imports',
    title: 'Bulk uploads (Imports)',
    words: 'import upload bulk csv excel sample format dry run preview commit failed rows',
    text: '• Download the sample format for the record type, fill it (UTF-8 CSV or Excel), and upload it in Imports or from the module’s toolbar.\n• Check the preview and fix any errors in the file; repeat until clean.\n• Then commit, and check the success count and failed rows.\nFor camps, use Camp One → Create Camps → Camp Upload instead.',
  },
  {
    id: 'email-centre',
    module: 'Email Centre',
    title: 'Email Centre and Client MIS',
    words: 'email centre emails notification rules templates settings activity client mis report to client schedule pause send test',
    text: 'Email Centre (admins) has tabs: Overview, Activity (every email sent, with clear and delete), Client MIS, Notification rules (an on/off switch for every email), Templates (with preview and restore) and Settings. Client MIS sends each client a camp report on chosen days: choose the client, recipients and Excel rows, Preview, Send test to me, then Turn on; Pause stops it and Sending history shows what went. Routine reminders go by WhatsApp rather than email.',
  },
  {
    id: 'zen-voice',
    module: 'Zen Voice',
    title: 'Turn text into speech with Zen Voice',
    words: 'zen voice text to speech audio hinglish aditi arjun speed wav listen download',
    text: 'Zen Voice reads text aloud in Hinglish or Indian English. Choose a voice, type or paste the text, set the speed and press play. It makes one audio at a time, on Tylo’s own server.',
  },
  {
    id: 'whatsapp-centre',
    module: 'WhatsApp Centre',
    title: 'WhatsApp Centre',
    words: 'whatsapp messages templates sent received chat reminders',
    text: 'WhatsApp Centre (admins) is where WhatsApp messages to and from TYLO ONE are set up and tracked. Routine reminders and alerts go by WhatsApp; formal and critical messages go by email. You see the conversations of programs assigned to you or your team; a Super Admin sees all.',
  },
  {
    id: 'break-monitoring',
    module: 'Break Monitoring',
    title: 'Break Monitoring',
    words: 'break monitoring breaks lock pc shift start my shift break slot over 1 hour attendance absent leave holiday office pc helper manage pcs',
    text: 'Break Monitoring (admins, office network only) tracks breaks on approved office PCs: locking the PC starts a break and unlocking ends it. Three people can be on break at once and each has 1 hour a day; an alarm sounds for anyone over 1 hour or locked without a slot until an admin acknowledges it. Shifts are set per person in Access Control. Admins can mark Absent, On leave or Holiday, see break totals for a date range and export them. Manage PCs gives a one-time code to connect each PC.',
  },
  {
    id: 'performance',
    module: 'Performance',
    title: 'Health Care Worker scores',
    words: 'performance score scorecard kpi rating punctuality backout grooming escalation coaching needs support',
    text: 'Performance (Super Admin only) shows a monthly score out of 100 for each Health Care Worker, worked out from their camps: camps kept, punctuality, In Selfie, attire and lab coat, and escalations. Open a name to see each measure and the camps behind it. Each needs 5 camps in the month for a score, and missing details are not counted as a fault. Scores are on trial and are for coaching only.',
  },
  {
    id: 'client-one',
    module: 'Client One',
    title: 'Client One portal',
    words: 'client one portal client login pin camp register client view',
    text: 'Client One gives clients a view of their camps, HQs and documents, controlled by the access settings in their Client Master. Clients can see their camp register but cannot change payouts.',
  },
]);

const STOP = new Set(
  'a an and are as at be by can could do does for from get go how i if in into is it its me my of on or our please should so that the their them then there this to us was we what when where which who why will with would you your tell show give help need want about'.split(' '),
);

/** Lower-case word roots, so "approving", "approved" and "approve" match. */
export function wordsOf(text) {
  return (String(text || '').toLowerCase().match(/[a-z0-9]+/g) || [])
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => w.replace(/(?:ing|ed|es|s)$/, '') || w);
}

const INDEX = ZEN_GUIDES.map((g) => ({
  guide: g,
  title: new Set(wordsOf(g.title)),
  words: new Set(wordsOf(g.words)),
  text: new Set(wordsOf(g.text)),
}));
/** Rare words count more than words found in many guides. */
const RARITY = (() => {
  const seen = new Map();
  for (const entry of INDEX) for (const w of new Set([...entry.title, ...entry.words, ...entry.text])) seen.set(w, (seen.get(w) || 0) + 1);
  return (w) => Math.log(1 + INDEX.length / (seen.get(w) || INDEX.length));
})();

/**
 * The guides that best fit a question, best first.
 * @param {string} question  the latest question (stand-ins for names are fine)
 * @param {{ module?: string, limit?: number, maxChars?: number }} [options]
 */
export function findGuides(question, { module = '', limit = 3, maxChars = 1800 } = {}) {
  const asked = [...new Set(wordsOf(question))];
  if (!asked.length) return [];
  const scored = INDEX.map((entry) => {
    let score = 0;
    for (const w of asked) {
      const weight = RARITY(w);
      if (entry.title.has(w)) score += 3 * weight;
      else if (entry.words.has(w)) score += 2 * weight;
      else if (entry.text.has(w)) score += weight;
    }
    if (score && entry.guide.module === module) score *= 1.3;
    return { guide: entry.guide, score };
  })
    .filter((s) => s.score >= 1.5)
    .sort((a, b) => b.score - a.score);
  const picked = [];
  let chars = 0;
  for (const { guide, score } of scored) {
    if (picked.length >= limit || chars + guide.text.length > maxChars) break;
    // Far weaker matches add noise, not help
    if (picked.length && score < scored[0].score * 0.45) break;
    picked.push(guide);
    chars += guide.text.length;
  }
  return picked;
}

/** The guides as a prompt section, or '' when none fit. */
export function guidesForPrompt(guides) {
  return guides.map((g) => `${g.title} (${g.module}):\n${g.text}`).join('\n\n');
}
