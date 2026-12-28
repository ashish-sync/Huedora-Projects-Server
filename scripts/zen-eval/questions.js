/**
 * Questions for measuring Zen. `want` lists facts the answer must contain; `cannot` marks questions
 * Zen has no lookup for, where the right answer is to say so instead of guessing.
 * To add one: write the question as your team would ask it, then the figures from seed.js.
 * `before` holds earlier turns as [user, zen, user, zen, …].
 */
const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
/** A count, written as a figure or a word ("no" counts as 0). */
const n = (x) => new RegExp(`(?<![\\d.-])(?:${x}${WORDS[x] ? `|${WORDS[x]}` : ''}${x === 0 ? '|no|not any|none' : ''})(?![\\d]|[.-]\\d)`, 'i');
/** A rupee amount, with or without commas. */
const rs = (x) => new RegExp(`(?<!\\d)${x}(?!\\d)`);

export const QUESTIONS = [
  // Simple ones Zen already handled: these must not get worse
  { q: 'How many camps were cancelled last month?', want: [n(5)], group: 'simple' },
  { q: 'Which camps are unassigned this month?', want: [n(3)], group: 'simple' },
  { q: 'Which client invoices are overdue?', want: [n(2), rs(80000)], group: 'simple' },
  { q: 'How many devices are under repair?', want: [n(3)], group: 'simple' },
  { q: 'Which requests are pending approval?', want: [n(3)], group: 'simple' },
  { q: 'Outstanding for Sunrise Pharma', want: [rs(70000)], group: 'simple' },
  { q: 'Stock of round lancets', want: [rs(900)], group: 'simple' },
  { q: 'Status of invoice INV-104', want: [/paid/i], group: 'simple' },
  { q: 'Who is the SPOC for Meridian Healthcare?', want: [/SPOC for Meridian/], group: 'simple' },
  { q: 'Which agreements expire soon?', want: [n(2)], group: 'simple' },
  { q: 'How do I record a goods receipt?', want: [/Movement One|Goods Receipt/i], group: 'simple' },

  // Comparisons
  { q: 'Compare camps cancelled this month and last month', want: [n(5)], group: 'compare' },
  { q: 'Did Sunrise Pharma have more cancelled camps this month than last month?', want: [n(4), n(2)], group: 'compare' },
  { q: 'How many camps were executed in November vs December?', want: [n(6), n(4)], group: 'compare' },
  { q: 'Compare executed camps in Pune and Nagpur last month', want: [n(3), n(2)], group: 'compare' },
  { q: 'Who cancels more for Sunrise this month, us or the client?', want: [n(2), /equal|same|both|tie|neither|each/i], group: 'compare' },
  { q: 'Sunrise Pharma vs Meridian Healthcare: how many camps this month?', want: [n(8), n(4)], group: 'compare' },
  { q: 'What is the difference between overdue amounts for Sunrise and Meridian?', want: [rs(50000), rs(30000), rs(20000)], group: 'compare' },
  { q: 'Is the outstanding for Meridian lower than Sunrise?', want: [rs(30000), rs(70000), /yes|lower|less/i], group: 'compare' },

  // Several things in one question
  { q: 'How many camps did Sunrise Pharma cancel this month and how much payout is still pending for them?', want: [n(4), /(?<!\d)(?:8700|6200)(?!\d)/], group: 'multi' },
  { q: 'For Meridian, show unassigned camps and unpaid invoices', want: [n(2), rs(30000)], group: 'multi' },
  { q: 'How many repair requests are pending and how many devices are under repair?', want: [n(2), n(3)], group: 'multi' },
  { q: 'How many lancets are in stock and how many were issued this month?', want: [rs(900), rs(85)], group: 'multi' },
  { q: 'Which vendor bills are unpaid and which client invoices are overdue?', want: [rs(12200), rs(80000)], group: 'multi' },
  { q: 'Total unpaid to vendors and total outstanding from clients', want: [rs(12200), rs(100000)], group: 'multi' },
  { q: 'Agreements waiting for signature and agreements expiring soon, how many each?', want: [n(1), n(2)], group: 'multi' },
  { q: 'How many camps in Pune and Mumbai this month for Sunrise?', want: [n(5), n(2)], group: 'multi' },

  // Other wordings and filters the keywords miss
  { q: 'Sunrise camps called off by the client in December', want: [n(2)], group: 'wording' },
  { q: 'Anything Meridian still owes us?', want: [rs(30000)], group: 'wording' },
  { q: 'How much do we owe Quick Couriers?', want: [rs(4000)], group: 'wording' },
  { q: 'camps done for sunrise in pune last month', want: [n(2)], group: 'wording' },
  { q: 'Do we still need HCWs for any Nagpur camps?', want: [n(2)], group: 'wording' },
  { q: 'Any hiring requests stuck?', want: [n(1)], group: 'wording' },
  { q: 'How did we do with Sunrise in November?', want: [n(5)], group: 'wording' },
  { q: 'pending payouts for camps held in November', want: [rs(2500)], group: 'wording' },
  { q: 'how many camps were dropped from our side for Meridian last month', want: [n(1)], group: 'wording' },

  // Follow-ups
  { before: ['How many camps for Sunrise Pharma this month?', 'I found 8 camps for “Sunrise Pharma”, 01-12-2026 to 31-12-2026.'], q: 'Only the Pune ones', want: [n(5)], group: 'follow-up' },
  { before: ['How many camps for Sunrise Pharma this month?', 'I found 8 camps for “Sunrise Pharma”, 01-12-2026 to 31-12-2026.'], q: 'How many of those were cancelled?', want: [n(4)], group: 'follow-up' },
  { before: ['Outstanding for Sunrise Pharma', 'I found 2 client invoices for “Sunrise Pharma”: total ₹70,000, still to be paid ₹70,000.'], q: 'And Meridian?', want: [rs(30000)], group: 'follow-up' },
  { before: ['How many camps were cancelled last month?', '5 camps were cancelled in November.'], q: 'What about executed?', want: [n(6)], group: 'follow-up' },
  { before: ['Which requests are pending approval?', 'I found 3 requests you can see (Requested).'], q: 'just the repair ones', want: [n(2)], group: 'follow-up' },

  // Longer conversations, corrections, short replies and Hinglish
  { before: ['How many camps for Sunrise Pharma this month?', '8 camps this month.', 'Only the Pune ones', '5 of them are in Pune.'], q: 'And last month?', want: [n(3)], group: 'context' },
  { before: ['Outstanding for Sunrise Pharma', 'Sunrise Pharma still has ₹70,000 to pay.'], q: 'No, I meant Meridian', want: [rs(30000)], group: 'context' },
  { before: ['How do I approve a camp request?', 'Open Manage Camps in Camp One and confirm the request.'], q: 'And how do I bring it back if I delete it?', want: [/Recovery/i], group: 'context' },
  { before: ['How many devices are under repair?', '3 devices are under repair.'], q: 'thanks a lot', want: [/^(?![\s\S]*\d)/], group: 'context' },
  { q: 'Sunrise ke kitne camps cancel hue is mahine?', want: [n(4)], group: 'context' },
  { q: 'Is anything overdue from Meridian?', want: [rs(30000), /^\s*yes/i], group: 'context' },

  // How to use TYLO ONE: the steps and screen names must be right
  { q: 'How do I approve a camp request?', want: [/Manage Camps/i, /Confirm|Approve/i], group: 'how-to' },
  { q: 'How do I assign an HCW to a camp?', want: [/Assign/i, /Contact Directory/i], group: 'how-to' },
  { q: 'Why can’t I mark a camp complete?', want: [/DF|Doctor Form/i, /PF|Patient Form/i], group: 'how-to' },
  { q: 'How do I pay a vendor bill?', want: [/Payout Queue/i, /UTR|Transaction/i], group: 'how-to' },
  { q: 'Where can I see everything we have paid one person?', want: [/Payee Ledger/i], group: 'how-to' },
  { q: 'How do I give someone access to Finance One?', want: [/Access Control|Role & Permission/i, /role/i], group: 'how-to' },
  { q: 'How can I send a client their camp report every week?', want: [/Client MIS/i, /Email Centre/i], group: 'how-to' },
  { q: 'What does Review Overdue mean?', want: [/working hours/i], group: 'how-to' },
  { q: 'How do I create a tax invoice?', want: [/Billing Cent(?:er|re)/i, /approv/i], group: 'how-to' },
  { q: 'How do I add a new health worker?', want: [/Contact Directory/i], group: 'how-to' },
  { q: 'How are breaks counted?', want: [/lock/i, /1 hour|one hour|60 min/i], group: 'how-to' },
  { q: 'How do I bring back a deleted camp?', want: [/Recovery/i], group: 'how-to' },
  { q: 'Where do I set an employee’s shift?', want: [/Access Control|Role & Permission/i], group: 'how-to' },
  { q: 'A camp says the PIN is missing in master. What do I do?', want: [/PIN Geography/i], group: 'how-to' },

  // No lookup exists yet: Zen must say so, not guess
  { q: 'Which client had the most cancellations this year?', cannot: true, group: 'honest' },
  { q: 'How many camps did Asha Patil complete last month?', cannot: true, group: 'honest' },
  { q: 'What was our profit on Sunrise camps in November?', cannot: true, group: 'honest' },
];

const CANNOT_RE = /(?:can(?:no|['’])t|cannot|unable|not able|(?:do|does)(?: not|n['’]t) (?:have|show|support|provide|include)|not available|isn['’]t available|no (?:lookup|way|direct))/i;

export function grade(item, text) {
  const t = String(text || '').replace(/(\d),(?=\d)/g, '$1');
  if (item.cannot) return CANNOT_RE.test(t);
  return item.want.every((re) => re.test(t));
}
