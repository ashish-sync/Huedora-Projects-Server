/**
 * Skills: Movement One.
 *  - stock_lookup (server_only): one transaction by TXN or AWB number, or stock on hand for a product.
 *  - movement_summary (ai_context): counts and quantities only.
 * Recipient phone numbers, addresses and costs are never included.
 * Access: logistics:read or logistics:write, the same as Movement One.
 */
import { formatDate } from '../../../utils/dateFormat.js';
import { escapeRegex } from '../../../utils/escapeRegex.js';
import { extractIdentifier, inRange, isHowTo, istDay, parseDateRange, stripDatePhrases, tally, thisMonth } from './askShared.js';
import { zenAccess, zenData, zenLoaders } from './readOnlyData.js';
import { recordsCard } from './recordsCard.js';

const INWARD = '/movement-one/inward';
const OUTWARD = '/movement-one/outward';
const TXN_RE = /\btxn[-\s]?(\d{1,10})\b/i;

const canUse = ({ permissions }) =>
  zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.LOGISTICS_READ) ||
  zenAccess.hasPermission(permissions, zenAccess.PERMISSIONS.LOGISTICS_WRITE);

const itemName = (r) =>
  r.productName || r.deviceName || r.itemName || r.partName || r.accessoryName || r.documentNumber || 'Item';
const sum = (rows, field) => rows.reduce((n, r) => n + (Number(r[field]) || 0), 0);

const STOCK_PATTERNS = [
  /\b(?:stock|quantity|qty|availability)\s+(?:on hand\s+|available\s+|left\s+)?(?:of|for)\s+(.+)$/i,
  /\bhow (?:many|much)\s+(.+?)\s+(?:(?:do we have|are|is|have we got)\s+)?(?:left\s+|available\s+)?(?:in|on)\s+(?:stock|hand|(?:the\s+)?warehouse)\b/i,
  /\b(?:do we have|is there|are there|any)\s+(.+?)\s+in\s+(?:stock|(?:the\s+)?warehouse)\b/i,
  /^(?:what(?:['’]s| is) the\s+|check\s+|show(?: me)?\s+)?(.+?)\s+stock$/i,
];
const NOT_A_PRODUCT_RE =
  /^(?:(?:the|our|current|total|available|low|in|on|all|any|items?|products?|goods|units?|what|how|much|many|is|are|warehouse|movement|one|devices?|summary|status|overall|closing|opening)\s*)+$/i;

/** "stock of Round Lancets", "how many lancets in stock", "Round Lancets stock" → product name, or '' */
export function extractStockProduct(text) {
  const t = stripDatePhrases(text).replace(/[?.!]+$/, '').trim();
  for (const re of STOCK_PATTERNS) {
    const m = t.match(re);
    if (!m) continue;
    const name = m[1]
      .replace(/[“”"`]/g, '')
      .replace(/^(?:the|our|any|all|current|total|available)\s+/i, '')
      .replace(/\s+(?:in|at|from)\s+(?:stock|(?:the\s+)?warehouse)$/i, '')
      .trim();
    if (name.length >= 2 && !NOT_A_PRODUCT_RE.test(name)) return name.slice(0, 80);
  }
  return '';
}

function txnItem(r) {
  const type = zenLoaders.movementType(r.entryType);
  const out = type === 'Outward';
  return {
    id: r._id,
    title: r.uniqueKey || 'Transaction',
    sub: itemName(r),
    to: out ? OUTWARD : INWARD,
    fields: {
      Type: out ? 'Goods issue' : type === 'Inward' ? 'Goods receipt' : type,
      Status: out ? r.dispatchStatus || 'Open' : '',
      Quantity: r.qty,
      Date: formatDate(r.transactionDate || r.transactionDateTime),
      Recipient: out ? r.recipientName || r.employeeName || r.name : '',
      Vendor: out ? '' : r.vendor,
      City: out ? r.city : '',
      Mode: out ? r.deliveryMode : '',
      AWB: r.awbNumber,
    },
  };
}

async function findTransaction(params) {
  const filter = params.txn
    ? { uniqueKey: new RegExp(`^TXN-0*${params.txn.replace(/^0+(?=\d)/, '')}$`, 'i') }
    : { awbNumber: new RegExp(`^${escapeRegex(params.awb)}$`, 'i') };
  const rows = await zenData.inOut.find({ isDeleted: false, ...filter }).limit(5);
  const first = rows[0] && txnItem(rows[0]);
  const asked = params.txn ? `TXN-${params.txn}` : `AWB ${params.awb}`;
  return {
    text: first
      ? `${first.title} is a ${first.fields.Type.toLowerCase()} of ${first.fields.Quantity} × ${first.sub}${first.fields.Status ? `, status ${first.fields.Status}` : ''}.`
      : `I couldn’t find ${asked} in Movement One. Check the number and try again.`,
    card: recordsCard({ label: 'Stock transaction', items: rows.map(txnItem) }),
    resultCount: rows.length,
  };
}

async function findStock(product) {
  // Every word must appear, in any order: "lancets round" still finds "RGB — Round Lancets"
  const words = product.split(/\s+/).map((w) => new RegExp(escapeRegex(w.replace(/s$/i, '')), 'i'));
  const [rows, warehouses] = await Promise.all([
    zenData.stock
      .find({ isDeleted: false, status: 'Available', $and: words.map((re) => ({ $or: [{ name: re }, { sku: re }] })) })
      .limit(5000),
    zenData.warehouses.find({ isDeleted: false }),
  ]);
  const warehouseName = new Map(warehouses.map((w) => [String(w._id), w.name || w.code || '']));
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.name}|${r.warehouseId || ''}`;
    if (!groups.has(key)) {
      groups.set(key, {
        name: r.name || r.sku || 'Item',
        warehouse: warehouseName.get(String(r.warehouseId || '')) || '',
        qty: 0,
        batches: new Set(),
        expiry: '',
      });
    }
    const g = groups.get(key);
    const n = Number(r.quantity) || 0;
    if (n <= 0) continue;
    g.qty += n;
    if (r.batchNumber) g.batches.add(r.batchNumber);
    const expiry = istDay(r.expiryDate);
    if (expiry && (!g.expiry || expiry < g.expiry)) g.expiry = expiry;
  }
  const items = [...groups.values()].sort((a, b) => b.qty - a.qty);
  const total = items.reduce((n, g) => n + g.qty, 0);
  const names = [...new Set(items.map((g) => g.name))];
  let text = `I couldn’t find any stock record for “${product}” in Movement One. Check the product name.`;
  if (names.length === 1) text = `${names[0]}: ${total} available in stock.`;
  else if (names.length > 1) text = `${names.length} products match “${product}”, with ${total} available in total.`;
  return {
    text,
    card: recordsCard({
      label: 'Stock on hand',
      items: items.map((g) => ({
        title: g.name,
        fields: {
          Available: g.qty,
          Warehouse: g.warehouse,
          Batches: g.batches.size || '',
          'Earliest expiry': g.expiry ? formatDate(g.expiry) : '',
        },
      })),
      to: '/movement-one',
      linkLabel: 'Open Movement One',
    }),
    resultCount: items.length,
  };
}

export const stockLookup = {
  id: 'stock_lookup',
  title: 'A stock transaction, or stock on hand for a product',
  privacy: 'server_only',

  match(text) {
    const t = String(text || '');
    if (isHowTo(t)) return null;
    const txn = t.match(TXN_RE);
    if (txn) return { txn: txn[1] };
    if (/\bawb\b/i.test(t)) {
      const awb = extractIdentifier(t);
      if (awb) return { awb };
    }
    const product = extractStockProduct(t);
    return product ? { product } : null;
  },

  canUse,

  run: ({ params }) => (params.product ? findStock(params.product) : findTransaction(params)),

  forbiddenText:
    'You don’t have access to Movement One, so I can’t look up stock for you. Ask your admin if you need it.',
};

const MOVEMENT_RE =
  /\b(movement one|goods (?:receipts?|issues?)|inwards?|outwards?|dispatch(?:es|ed)?|pods?|shipments?|in transit|rto|stock)\b/i;
const ASK_RE =
  /\b(how many|how much|count|number of|total|summary|summari[sz]e|breakdown|status|pending|open|delivered|in transit|low|any|received|issued|overview|which|list|show)\b/i;

export function summarizeMovement(rows, stock, range) {
  const typed = rows.map((r) => ({ r, type: zenLoaders.movementType(r.entryType) }));
  const inPeriod = typed.filter(({ r }) => inRange(r.transactionDate || r.transactionDateTime, range));
  const of = (type) => inPeriod.filter((x) => x.type === type).map((x) => x.r);
  const status = (r) => r.dispatchStatus || 'Open';
  const receipts = of('Inward');
  const issues = of('Outward');
  const open = typed
    .filter((x) => x.type === 'Outward' && zenLoaders.isIssueInProgress(x.r.dispatchStatus))
    .map((x) => x.r);
  const other = ['Transfer', 'Return', 'Stock Adjustment'].map((t) => `${t} ${of(t).length}`).join(', ');
  const available = stock.filter((s) => s.status === 'Available');
  const low = available.filter(
    (s) => Number(s.lowStockThreshold) > 0 && (Number(s.quantity) || 0) <= Number(s.lowStockThreshold),
  );
  return [
    `Movement One, ${range.label}:`,
    `- Goods receipts: ${receipts.length} (quantity ${sum(receipts, 'qty')})`,
    `- Goods issues: ${issues.length} (quantity ${sum(issues, 'qty')}); by status: ${tally(issues, status)}`,
    `- Other entries: ${other}`,
    `- Goods issues not yet closed, all dates: ${open.length} (${tally(open, status)})`,
    `- Stock available now, all warehouses: quantity ${sum(available, 'quantity')}; stock lines at or below their low-stock level: ${low.length}`,
  ].join('\n');
}

export const movementSummary = {
  id: 'movement_summary',
  title: 'Movement One receipts, issues and stock totals',
  privacy: 'ai_context',

  match(text) {
    const t = String(text || '');
    return MOVEMENT_RE.test(t) && ASK_RE.test(t) && !isHowTo(t) ? { question: t } : null;
  },

  canUse,

  async run({ params, now = new Date() }) {
    const range = parseDateRange(params.question, now) || thisMonth(now);
    const [rows, stock] = await Promise.all([
      // Only the fields counted are read: no names, phone numbers or costs
      zenData.inOut.find(
        { isDeleted: false },
        { entryType: 1, qty: 1, transactionDate: 1, transactionDateTime: 1, dispatchStatus: 1 },
      ),
      zenData.stock.find({ isDeleted: false }, { status: 1, quantity: 1, lowStockThreshold: 1 }),
    ]);
    return {
      context: `${summarizeMovement(rows, stock, range)}\nWhere to see it: Movement One > Goods Receipt and Goods Issue.`,
      resultCount: rows.length,
    };
  },

  forbiddenContext: 'This user does not have access to Movement One. Say so politely and do not guess any numbers.',
};
