import { toPlain } from './filedb.js';
import { queryCollection } from './persistence.js';

/**
 * Only the named fields of every matching record, as plain rows without save().
 * For adding up or counting thousands of records. `fields`: names separated by spaces.
 */
export async function readFields(model, filter, fields) {
  const { data } = await queryCollection(model.modelName, {
    filter,
    projection: Object.fromEntries(fields.split(' ').map((field) => [field, 1])),
    count: false,
  });
  return data.map(toPlain);
}
