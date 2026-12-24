/** Date of birth, PIN and city cells of the Contact Directory Excel. */
import { AppError } from '../../utils/helpers.js';
import { parseLocalDateInput } from '../campOps/campOps.helpers.js';
import { istTodayIso } from '../campOps/istTime.js';
import { readPersonalDetails } from '../common/personalDetails.js';
import { GeoCity, GeoPinCode } from '../geo/geo.model.js';
import { enrichPinRecord } from '../geo/pinCode.service.js';

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/** Cell to YYYY-MM-DD, or '' when blank. Dates are read day first. */
export function readImportDate(value, column) {
  if (value == null || String(value).trim() === '') return '';
  let iso = parseLocalDateInput(value);
  // 15-08-95 is 1995: nobody is born in the future.
  if (iso && iso > istTodayIso() && /\D\d{2}$/.test(String(value).trim())) iso = `${Number(iso.slice(0, 4)) - 100}${iso.slice(4)}`;
  if (!iso) throw new AppError(`${column} "${value}" is not a date. Use DD-MM-YYYY`, 400, 'VALIDATION_ERROR');
  return readPersonalDetails({ dateOfBirth: iso }).dateOfBirth;
}

/**
 * Reads one person's place the way the form does: a PIN fills city and state, a city fills its state.
 * Returns only what is known, so a blank cell never empties what is saved.
 */
export function createWorkerPlaceReader() {
  let cities = null;
  return async ({ pinCode = '', city = '', state = '' }) => {
    const pin = String(pinCode).replace(/\s+/g, '');
    if (pin && !/^[1-9]\d{5}$/.test(pin)) throw new AppError('Employee PIN Code must be 6 digits', 400, 'VALIDATION_ERROR');
    const place = pin ? { pinCode: pin } : {};
    if (!city) {
      const row = pin ? await GeoPinCode.findOne({ pinCode: pin, isDeleted: false, isActive: true }) : null;
      const found = row ? await enrichPinRecord(row) : null;
      const name = found?.cityName || found?.districtName;
      return name ? { ...place, city: name, state: found.stateName || '' } : place;
    }
    cities ||= await GeoCity.find({ isDeleted: false, isActive: true });
    const matches = cities.filter((c) => same(c.name, city) && (!state || same(c.stateName, state)));
    if (matches.length === 1) return { ...place, city: matches[0].name, state: matches[0].stateName };
    if (state) return { ...place, city, state };
    throw new AppError(
      matches.length
        ? `Employee City "${city}" is in more than one state. Fill in Employee State too`
        : `Employee City "${city}" is not in the city list. Check the spelling, or fill in Employee State too`,
      400,
      'VALIDATION_ERROR',
    );
  };
}
