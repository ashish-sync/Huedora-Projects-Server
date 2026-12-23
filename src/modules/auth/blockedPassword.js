import bcrypt from 'bcryptjs';

/**
 * The old shared starting password for staff is retired, so it must
 * never open an account again. Only its hash is kept, to recognise and refuse it.
 */
const RETIRED_PASSWORD_HASH = '$2a$12$Z3hjsh9R/eSB3uZxBEBz2eKJJbDdhO/ybwuhVYDZPQzznKMQoj47m';
let retiredHash = RETIRED_PASSWORD_HASH;

export async function isRetiredPassword(password) {
  return typeof password === 'string' && password !== '' && bcrypt.compare(password, retiredHash);
}

/** True for accounts the old staff import created, without needing the password itself. */
export function hasRetiredHash(user) {
  return user?.passwordHash === retiredHash;
}

/** Tests use a stand-in, so the real password never appears in the code again. */
export function setRetiredHashForTests(hash) {
  retiredHash = hash || RETIRED_PASSWORD_HASH;
}
