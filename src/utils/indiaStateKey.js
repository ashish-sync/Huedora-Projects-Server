/**
 * Map any spelling of an Indian state / UT (full name, old name, ISO code) to the
 * region key used by the Movement One India map. Kept in step with the client copy
 * at `Tylo One - Client/src/shared/indiaStateKey.js`.
 *
 * Jammu & Kashmir and Ladakh share one region, as do Dadra & Nagar Haveli and
 * Daman & Diu (the boundary source predates those changes).
 */

const ALIASES = {
  'andaman and nicobar': 'andaman-nicobar',
  'andaman and nicobar island': 'andaman-nicobar',
  'andaman and nicobar islands': 'andaman-nicobar',
  an: 'andaman-nicobar',
  'andhra pradesh': 'andhra-pradesh',
  ap: 'andhra-pradesh',
  'arunachal pradesh': 'arunachal-pradesh',
  'arunanchal pradesh': 'arunachal-pradesh',
  ar: 'arunachal-pradesh',
  assam: 'assam',
  as: 'assam',
  bihar: 'bihar',
  br: 'bihar',
  chandigarh: 'chandigarh',
  ch: 'chandigarh',
  chhattisgarh: 'chhattisgarh',
  chattisgarh: 'chhattisgarh',
  cg: 'chhattisgarh',
  ct: 'chhattisgarh',
  'dadra and nagar haveli': 'dnh-dd',
  'dadara and nagar havelli': 'dnh-dd',
  'daman and diu': 'dnh-dd',
  'dadra and nagar haveli and daman and diu': 'dnh-dd',
  dn: 'dnh-dd',
  dd: 'dnh-dd',
  dh: 'dnh-dd',
  delhi: 'delhi',
  'new delhi': 'delhi',
  'nct of delhi': 'delhi',
  'national capital territory of delhi': 'delhi',
  dl: 'delhi',
  goa: 'goa',
  ga: 'goa',
  gujarat: 'gujarat',
  gj: 'gujarat',
  haryana: 'haryana',
  hr: 'haryana',
  'himachal pradesh': 'himachal-pradesh',
  hp: 'himachal-pradesh',
  'jammu and kashmir': 'jammu-kashmir-ladakh',
  'jammu kashmir': 'jammu-kashmir-ladakh',
  jk: 'jammu-kashmir-ladakh',
  ladakh: 'jammu-kashmir-ladakh',
  la: 'jammu-kashmir-ladakh',
  'jammu and kashmir and ladakh': 'jammu-kashmir-ladakh',
  jharkhand: 'jharkhand',
  jh: 'jharkhand',
  karnataka: 'karnataka',
  ka: 'karnataka',
  kerala: 'kerala',
  kl: 'kerala',
  lakshadweep: 'lakshadweep',
  ld: 'lakshadweep',
  'madhya pradesh': 'madhya-pradesh',
  mp: 'madhya-pradesh',
  maharashtra: 'maharashtra',
  mh: 'maharashtra',
  manipur: 'manipur',
  mn: 'manipur',
  meghalaya: 'meghalaya',
  ml: 'meghalaya',
  mizoram: 'mizoram',
  mz: 'mizoram',
  nagaland: 'nagaland',
  nl: 'nagaland',
  odisha: 'odisha',
  orissa: 'odisha',
  or: 'odisha',
  od: 'odisha',
  puducherry: 'puducherry',
  pondicherry: 'puducherry',
  py: 'puducherry',
  punjab: 'punjab',
  pb: 'punjab',
  rajasthan: 'rajasthan',
  rj: 'rajasthan',
  sikkim: 'sikkim',
  sk: 'sikkim',
  'tamil nadu': 'tamil-nadu',
  tamilnadu: 'tamil-nadu',
  tn: 'tamil-nadu',
  telangana: 'telangana',
  ts: 'telangana',
  tg: 'telangana',
  tripura: 'tripura',
  tr: 'tripura',
  'uttar pradesh': 'uttar-pradesh',
  up: 'uttar-pradesh',
  uttarakhand: 'uttarakhand',
  uttaranchal: 'uttarakhand',
  uk: 'uttarakhand',
  ut: 'uttarakhand',
  'west bengal': 'west-bengal',
  wb: 'west-bengal',
};

const REGION_KEYS = new Set(Object.values(ALIASES));

function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z\s-]/g, ' ')
    .replace(/\b(state|ut|union territory)\s+of\b/g, ' ')
    .replace(/[\s-]+/g, ' ')
    .trim();
}

/** Region key for a state name, ISO code or region key; '' when unknown. */
export function indiaStateKey(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (REGION_KEYS.has(raw.toLowerCase())) return raw.toLowerCase();
  return ALIASES[normalize(raw)] || '';
}
