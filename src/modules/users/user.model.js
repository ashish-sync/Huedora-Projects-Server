import { defineCollection } from '../../store/filedb.js';
import { softDelete } from '../common/counter.model.js';

export const User = defineCollection('users', {
  ...softDelete,
  isActive: true,
  failedLoginAttempts: 0,
  lockUntil: null,
  tokenVersion: 0,
  roleIds: [],
  grantedPermissions: [],
  designation: '',
  systemRole: '',
  reportingManagerId: null,
  /** Usual shift, an id from breaks.rules.js; empty when not set. */
  shift: '',
  /** Personal details, see common/personalDetails.js. The tick means they agreed to WhatsApp greetings. */
  dateOfBirth: '',
  whatsappGreetings: false,
  /** Why Tylo One took the tick off: stopped, unreachable or no_reply. */
  greetingsPaused: '',
  /** Relative upload path, e.g. `/uploads/avatars/….jpg` — signed in publicUser. */
  avatarUrl: '',
});
