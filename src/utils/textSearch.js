import { safeRegExp } from './escapeRegex.js';

/** The words someone typed: every one must be found, in any order and in any column. */
export function searchWords(q) {
  return [...new Set(String(q || '').trim().split(/\s+/).filter(Boolean))].slice(0, 12);
}

/**
 * Add a search to a list filter without disturbing the conditions already on it.
 * `alsoMatch(regex, word)` may return more clauses, for names the list looks up from other records.
 */
export async function applyLinkedSearch(filter, q, fields, alsoMatch) {
  const groups = await Promise.all(searchWords(q).map(async (word) => {
    const regex = safeRegExp(word);
    return [...fields.map((field) => ({ [field]: regex })), ...(await alsoMatch(regex, word))];
  }));
  return addGroups(filter, groups);
}

export function applyTextSearch(filter, q, fields) {
  return addGroups(filter, searchWords(q).map((word) => {
    const regex = safeRegExp(word);
    return fields.map((field) => ({ [field]: regex }));
  }));
}

function addGroups(filter, groups) {
  if (groups.length === 1 && !filter.$or) filter.$or = groups[0];
  else if (groups.length) filter.$and = [...(filter.$and || []), ...groups.map(($or) => ({ $or }))];
  return filter;
}

/** Clause for rows linked to any of these records; nothing when none matched. */
export function linkedTo(field, rows) {
  return rows.length ? [{ [field]: { $in: rows.map((row) => row._id) } }] : [];
}
