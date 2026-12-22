// Text clean-up with no dependencies (the server uses it for cache keys).


const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function below1000(n) {
  const parts = [];
  if (n >= 100) { parts.push(`${ONES[Math.floor(n / 100)]} hundred`); n %= 100; }
  if (n >= 20) { parts.push(TENS[Math.floor(n / 10)] + (n % 10 ? ` ${ONES[n % 10]}` : "")); }
  else if (n > 0 || !parts.length) parts.push(ONES[n]);
  return parts.join(" ");
}

/** Indian numbering in English words: 2,50,000 -> "two lakh fifty thousand". */
export function indianNumberWords(n) {
  if (n < 1000) return below1000(n);
  const parts = [];
  const crore = Math.floor(n / 1e7);
  const lakh = Math.floor((n % 1e7) / 1e5);
  const thousand = Math.floor((n % 1e5) / 1000);
  const rest = n % 1000;
  if (crore) parts.push(`${indianNumberWords(crore)} crore`);
  if (lakh) parts.push(`${below1000(lakh)} lakh`);
  if (thousand) parts.push(`${below1000(thousand)} thousand`);
  if (rest) parts.push(below1000(rest));
  return parts.join(" ");
}

const ABBREVIATIONS = [
  [/\bDr\./g, "Doctor"], [/\bMr\./g, "Mister"], [/\bMrs\./g, "Missus"], [/\bMs\./g, "Miss"],
  [/\bSt\./g, "Saint"], [/\bNo\.\s*(?=\d)/gi, "number "], [/\betc\./gi, "et cetera"],
  [/\be\.g\./gi, "for example"], [/\bi\.e\./gi, "that is"], [/\bvs\.?(?=\s)/gi, "versus"],
  [/\bapprox\.?(?=\s)/gi, "approximately"], [/\bw\.r\.t\.?/gi, "with respect to"],
];

export function cleanText(input) {
  let t = String(input).normalize("NFC");
  t = t.replace(/\r\n?/g, "\n");
  t = t.replace(/https?:\/\/\S+|www\.\S+/gi, " link ");
  t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "");
  for (const [re, rep] of ABBREVIATIONS) t = t.replace(re, rep);
  t = t.replace(/[।॥]/g, ".");
  // Digit grouping, Indian or Western: 1,50,000 / 150,000 -> 150000
  t = t.replace(/\d{1,3}(?:,\d{2,3})+(?!\d)/g, (m) => m.replace(/,/g, ""));
  // Currency: ₹500 / Rs. 500 / INR 500 -> 500 rupees
  t = t.replace(/(?:₹|\bRs\.?|\bINR)\s*(\d+(?:\.\d+)?)/gi, "$1 rupees");
  t = t.replace(/(\d)\s*%/g, "$1 percent");
  t = t.replace(/\s&\s/g, " and ");
  t = t.replace(/[‘’]/g, "'").replace(/[*_#~`^|<>{}[\]\\]/g, " ");
  t = t.replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n\n");
  return t.trim();
}
