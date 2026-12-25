const NAME_ORDER = new Intl.Collator('en', { sensitivity: 'base' });

/**
 * A to Z, ignoring case and accents. Same order as
 * `a.localeCompare(b, 'en', { sensitivity: 'base' })`, which sets the rules up again on
 * every comparison and is slow for thousands of names.
 */
export const compareNames = (a, b) => NAME_ORDER.compare(a, b);
