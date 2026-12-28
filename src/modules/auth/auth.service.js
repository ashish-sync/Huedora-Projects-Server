import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { User } from '../users/user.model.js';
import { RefreshToken } from './refreshToken.model.js';
import { hasRetiredHash, isRetiredPassword } from './blockedPassword.js';
import { AppError } from '../../utils/helpers.js';
import { writeAudit } from '../../utils/audit.js';
import { primaryClientOrigin } from '../../config/corsOrigins.js';
import { EmailDelivery } from '../emailCenter/emailCenter.model.js';
import { isEmailTransportConfigured } from '../emailCenter/emailCenter.service.js';
import {
  PASSWORD_RESET_RULE,
  canReceiveEmail,
  notifyAccountLocked,
  notifyPasswordChanged,
  sendPasswordResetEmail,
} from '../emailCenter/accountEmails.js';
import {
  alternateLegacyLocalEmail,
  normalizeLoginEmail,
} from '../../utils/legacyMigration.js';

const LOCK_MINUTES = 15;
const RESET_LINK_MINUTES = 30;
const MAX_RESET_LINKS = 3;

/** The database returns dates as text, so they must be parsed before comparing. */
const isLocked = (user) => Date.parse(user.lockUntil) > Date.now();

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function signAccess(user) {
  return jwt.sign(
    { sub: user._id.toString(), email: user.email, tv: user.tokenVersion },
    env.jwtAccessSecret,
    { expiresIn: env.jwtAccessExpires }
  );
}

function signRefresh(user) {
  return jwt.sign(
    { sub: user._id.toString(), tv: user.tokenVersion, typ: 'refresh' },
    env.jwtRefreshSecret,
    { expiresIn: `${env.jwtRefreshExpiresDays}d` }
  );
}

import { collectUserPermissions } from '../users/userAccess.js';
import { hasDirectReports } from '../users/user.hierarchy.js';
import { toSignedUploadUrl } from '../files/file.routes.js';

export function collectPermissions(user) {
  return [...collectUserPermissions(user)];
}

export function publicUser(user) {
  const manager = user.reportingManagerId;
  const managerObj =
    manager && typeof manager === 'object' && manager._id
      ? {
          id: manager._id,
          fullName: manager.fullName || '',
          email: manager.email || '',
          designation: manager.designation || '',
        }
      : null;
  const storedAvatar = String(user.avatarUrl || '').trim();

  return {
    id: user._id,
    email: user.email,
    username: user.username,
    fullName: user.fullName,
    phone: user.phone,
    designation: String(user.designation || '').trim(),
    systemRole: String(user.systemRole || '').trim(),
    shift: user.shift || '',
    dateOfBirth: user.dateOfBirth || '',
    whatsappGreetings: Boolean(user.whatsappGreetings),
    greetingsPaused: user.greetingsPaused || '',
    reportingManagerId: managerObj?.id || manager?._id || manager || null,
    reportingManager: managerObj,
    isActive: user.isActive !== false,
    roles: (user.roleIds || []).map((r) => ({
      id: r?._id || r,
      name: r?.name || '',
    })),
    grantedPermissions: Array.isArray(user.grantedPermissions) ? user.grantedPermissions : [],
    permissions: collectPermissions(user),
    lastLoginAt: user.lastLoginAt,
    passwordChangedAt: user.passwordChangedAt || null,
    avatarUrl: storedAvatar ? toSignedUploadUrl(storedAvatar) : '',
  };
}

/** What the app gets about the signed-in person. Managers can open Request One to decide their team's requests. */
export async function sessionUser(user) {
  return { ...publicUser(user), managesTeam: await hasDirectReports(user._id) };
}

async function findUserByLoginEmail(email) {
  const normalizedEmail = normalizeLoginEmail(email);
  let user = await User.findOne({
    email: normalizedEmail,
    isDeleted: false,
  })
    .populate('roleIds')
    .populate('reportingManagerId', 'fullName email designation');

  if (!user) {
    const legacyEmail = alternateLegacyLocalEmail(normalizedEmail);
    if (legacyEmail) {
      user = await User.findOne({
        email: legacyEmail,
        isDeleted: false,
      })
        .populate('roleIds')
        .populate('reportingManagerId', 'fullName email designation');
    }
  }

  return { user, normalizedEmail };
}

/** Every place that sets a staff password checks it here. */
export async function assertPasswordAllowed(password) {
  if (await isRetiredPassword(password)) {
    throw new AppError('That is the old starting password. Please choose a different one.', 400, 'VALIDATION_ERROR');
  }
}

/**
 * Knowing the retired password proves nothing, so it cannot sign in or set a new password.
 * The owner gets a link in their own mailbox instead.
 */
async function refuseRetiredPassword({ user, password, action, ip, userAgent, requestId }) {
  if (!(await isRetiredPassword(password))) return;
  await writeAudit({
    actorId: user._id,
    actorEmail: user.email,
    action,
    ip,
    userAgent,
    requestId,
    result: 'FAILURE',
    message: 'Old shared starting password refused',
  });
  const canEmail = isEmailTransportConfigured() && Boolean(primaryClientOrigin()) && canReceiveEmail(user);
  if (canEmail) {
    void sendPasswordResetLink({ email: user.email, ip, userAgent, requestId })
      .catch((err) => console.error('[auth] reset link failed:', err?.message || err));
  }
  throw new AppError(
    canEmail
      ? 'The old starting password no longer works. Open the link in the email we just sent you to set your own. If it does not arrive, ask your administrator.'
      : 'The old starting password no longer works. Please ask your administrator to set a new one.',
    403,
    'STARTING_PASSWORD_BLOCKED',
  );
}

export async function login({ email, password, ip, userAgent, requestId }) {
  const { user, normalizedEmail } = await findUserByLoginEmail(email);

  if (!user || !user.isActive) {
    await writeAudit({
      actorType: 'USER',
      actorEmail: email,
      action: 'USER.LOGIN_FAILURE',
      ip,
      userAgent,
      requestId,
      result: 'FAILURE',
      message: 'Invalid credentials or inactive',
    });
    throw new AppError('Invalid email or password', 401, 'INVALID_CREDENTIALS');
  }

  if (isLocked(user)) {
    throw new AppError('Account locked. Try again later.', 423, 'ACCOUNT_LOCKED');
  }

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    user.failedLoginAttempts += 1;
    if (user.failedLoginAttempts >= 5) {
      user.lockUntil = new Date(Date.now() + LOCK_MINUTES * 60 * 1000);
      user.failedLoginAttempts = 0;
    }
    await user.save();
    if (isLocked(user)) void notifyAccountLocked(user, { minutes: LOCK_MINUTES });
    await writeAudit({
      actorId: user._id,
      actorEmail: user.email,
      action: 'USER.LOGIN_FAILURE',
      ip,
      userAgent,
      requestId,
      result: 'FAILURE',
    });
    throw new AppError('Invalid email or password', 401, 'INVALID_CREDENTIALS');
  }

  await refuseRetiredPassword({ user, password, action: 'USER.LOGIN_FAILURE', ip, userAgent, requestId });

  user.failedLoginAttempts = 0;
  user.lockUntil = null;
  user.lastLoginAt = new Date();
  // Migrate leftover rebrand emails so future lookups use @tylo.local
  if (user.email !== normalizedEmail && normalizedEmail.endsWith('@tylo.local')) {
    user.email = normalizedEmail;
  }
  await user.save();

  const accessToken = signAccess(user);
  const refreshToken = signRefresh(user);
  const expiresAt = new Date(Date.now() + env.jwtRefreshExpiresDays * 24 * 60 * 60 * 1000);
  await RefreshToken.create({
    userId: user._id,
    tokenHash: hashToken(refreshToken),
    expiresAt,
    userAgent,
    ip,
  });

  await writeAudit({
    actorId: user._id,
    actorEmail: user.email,
    action: 'USER.LOGIN_SUCCESS',
    ip,
    userAgent,
    requestId,
  });

  return { accessToken, refreshToken, user: await sessionUser(user) };
}

export async function refresh({ refreshToken, ip, userAgent, requestId }) {
  if (!refreshToken) throw new AppError('Refresh token required', 401, 'UNAUTHORIZED');

  let payload;
  try {
    payload = jwt.verify(refreshToken, env.jwtRefreshSecret);
  } catch {
    throw new AppError('Invalid refresh token', 401, 'UNAUTHORIZED');
  }

  const tokenHash = hashToken(refreshToken);
  const stored = await RefreshToken.findOne({ tokenHash });

  if (!stored) {
    throw new AppError('Invalid refresh token', 401, 'UNAUTHORIZED');
  }

  if (stored.revokedAt) {
    await RefreshToken.updateMany(
      { userId: stored.userId, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    const compromised = await User.findOne({ _id: stored.userId });
    if (compromised) {
      compromised.tokenVersion = (compromised.tokenVersion || 0) + 1;
      await compromised.save();
    }
    await writeAudit({
      actorId: stored.userId,
      action: 'USER.REFRESH_REUSE_DETECTED',
      ip,
      userAgent,
      requestId,
    });
    throw new AppError('Session invalidated', 401, 'UNAUTHORIZED');
  }

  if (stored.expiresAt < new Date()) {
    throw new AppError('Refresh token expired', 401, 'UNAUTHORIZED');
  }

  const user = await User.findOne({ _id: payload.sub, isDeleted: false, isActive: true })
    .populate('roleIds')
    .populate('reportingManagerId', 'fullName email designation');
  if (!user || payload.tv !== user.tokenVersion || hasRetiredHash(user)) {
    throw new AppError('Session invalidated', 401, 'UNAUTHORIZED');
  }

  // Do not rotate the refresh token. Concurrent tabs all 401 when the access JWT
  // expires and would otherwise race: the loser is treated as theft and every
  // session (including the winner) is wiped. Reuse detection still applies after logout.
  stored.lastUsedAt = new Date();
  stored.ip = ip || stored.ip;
  stored.userAgent = userAgent || stored.userAgent;
  await stored.save();

  await writeAudit({
    actorId: user._id,
    actorEmail: user.email,
    action: 'USER.TOKEN_REFRESH',
    ip,
    userAgent,
    requestId,
  });

  return { accessToken: signAccess(user), refreshToken, user: await sessionUser(user) };
}

export async function logout({ refreshToken, user, ip, userAgent, requestId }) {
  let actor = user || null;
  let userId = actor?._id || null;

  if (refreshToken) {
    const tokenHash = hashToken(refreshToken);
    const stored = await RefreshToken.findOne({ tokenHash });
    if (stored) {
      userId = stored.userId || userId;
      if (!actor && stored.userId) {
        try {
          actor = await User.findOne({ _id: stored.userId });
        } catch {
          actor = null;
        }
      }
      // Revoke this session and any other live refresh tokens for the same user.
      await RefreshToken.updateMany(
        { userId: stored.userId, revokedAt: null },
        { $set: { revokedAt: new Date() } },
      );
    } else {
      await RefreshToken.updateOne({ tokenHash }, { $set: { revokedAt: new Date() } });
    }
  } else if (userId) {
    // Bearer-only logout (refresh cookie missing from the request): still kill sessions.
    await RefreshToken.updateMany(
      { userId, revokedAt: null },
      { $set: { revokedAt: new Date() } },
    );
  }

  // Invalidate access JWTs + auth cache so a late refresh/login race cannot linger.
  if (userId) {
    let fresh = null;
    try {
      fresh = await User.findOne({ _id: userId });
    } catch {
      fresh = null;
    }
    if (fresh) {
      actor = actor || fresh;
      fresh.tokenVersion = (fresh.tokenVersion || 0) + 1;
      await fresh.save();
      try {
        const { invalidateAuthCache } = await import('../../middleware/auth.js');
        invalidateAuthCache(userId);
      } catch {
        /* cache module optional in isolated tests */
      }
    }
  }

  await writeAudit({
    actorId: actor?._id || userId,
    actorEmail: actor?.email,
    action: 'USER.LOGOUT',
    ip,
    userAgent,
    requestId,
  });
}

export async function changePassword({ user, currentPassword, newPassword, requestId, ip }) {
  const fresh = await User.findById(user._id);
  const ok = await bcrypt.compare(currentPassword, fresh.passwordHash);
  if (!ok) throw new AppError('Current password is incorrect', 400, 'VALIDATION_ERROR');
  await refuseRetiredPassword({
    user: fresh, password: currentPassword, action: 'USER.PASSWORD_CHANGE_FAILURE', ip, requestId,
  });
  if (!newPassword || newPassword.length < 12) {
    throw new AppError('Password must be at least 12 characters', 400, 'VALIDATION_ERROR');
  }
  await assertPasswordAllowed(newPassword);
  fresh.passwordHash = await bcrypt.hash(newPassword, 12);
  fresh.passwordChangedAt = new Date();
  fresh.tokenVersion += 1;
  await fresh.save();
  await RefreshToken.updateMany({ userId: fresh._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
  await writeAudit({
    actorId: fresh._id,
    actorEmail: fresh.email,
    action: 'USER.PASSWORD_CHANGE',
    ip,
    requestId,
  });
  void notifyPasswordChanged(fresh);
}

/** Self-service reset from the login screen (requires current password). */
export async function resetPasswordWithCurrent({
  email,
  currentPassword,
  newPassword,
  requestId,
  ip,
  userAgent,
}) {
  const { user, normalizedEmail } = await findUserByLoginEmail(email);

  if (!user || !user.isActive) {
    await writeAudit({
      actorType: 'USER',
      actorEmail: email,
      action: 'USER.PASSWORD_RESET_FAILURE',
      ip,
      userAgent,
      requestId,
      result: 'FAILURE',
      message: 'Unknown or inactive account',
    });
    throw new AppError('Invalid email or current password', 401, 'INVALID_CREDENTIALS');
  }

  if (isLocked(user)) {
    throw new AppError('Account locked. Try again later.', 423, 'ACCOUNT_LOCKED');
  }

  const ok = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!ok) {
    user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
    if (user.failedLoginAttempts >= 5) {
      user.lockUntil = new Date(Date.now() + LOCK_MINUTES * 60 * 1000);
      user.failedLoginAttempts = 0;
    }
    await user.save();
    if (isLocked(user)) void notifyAccountLocked(user, { minutes: LOCK_MINUTES });
    await writeAudit({
      actorId: user._id,
      actorEmail: user.email,
      action: 'USER.PASSWORD_RESET_FAILURE',
      ip,
      userAgent,
      requestId,
      result: 'FAILURE',
    });
    throw new AppError('Invalid email or current password', 401, 'INVALID_CREDENTIALS');
  }

  await refuseRetiredPassword({
    user, password: currentPassword, action: 'USER.PASSWORD_RESET_FAILURE', ip, userAgent, requestId,
  });

  if (!newPassword || newPassword.length < 12) {
    throw new AppError('New password must be at least 12 characters', 400, 'VALIDATION_ERROR');
  }
  await assertPasswordAllowed(newPassword);
  if (newPassword === currentPassword) {
    throw new AppError('New password must be different from the current password', 400, 'VALIDATION_ERROR');
  }

  user.passwordHash = await bcrypt.hash(newPassword, 12);
  user.passwordChangedAt = new Date();
  user.tokenVersion += 1;
  user.failedLoginAttempts = 0;
  user.lockUntil = null;
  if (user.email !== normalizedEmail && normalizedEmail.endsWith('@tylo.local')) {
    user.email = normalizedEmail;
  }
  await user.save();
  await RefreshToken.updateMany({ userId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
  await writeAudit({
    actorId: user._id,
    actorEmail: user.email,
    action: 'USER.PASSWORD_RESET',
    ip,
    userAgent,
    requestId,
  });
  void notifyPasswordChanged(user);
}

/**
 * Signing key of a reset link. It includes the current password hash, so every link
 * stops working the moment the password changes: each one can be used only once.
 */
function resetLinkKey(user) {
  return hashToken(`password-reset:${env.jwtAccessSecret}:${user.passwordHash}:${user.email}`);
}

/** Says nothing about the account, only whether this server can send the email at all. */
export function assertResetEmailPossible() {
  if (!isEmailTransportConfigured() || !primaryClientOrigin()) {
    throw new AppError(
      'Password reset by email is not available right now. Please ask your administrator.',
      503,
      'EMAIL_NOT_CONFIGURED',
    );
  }
}

/** Emails a reset link if the account exists. The caller must answer the same way whatever happens here. */
export async function sendPasswordResetLink({ email, ip, userAgent, requestId }) {
  const { user } = await findUserByLoginEmail(email);
  let problem = '';
  if (!user || !user.isActive) problem = 'Unknown or inactive account';
  else if (!canReceiveEmail(user)) problem = 'No mailbox for this account';
  else {
    const recent = await EmailDelivery.countDocuments({
      triggerCode: PASSWORD_RESET_RULE,
      'meta.userId': String(user._id),
      createdAt: { $gte: new Date(Date.now() - RESET_LINK_MINUTES * 60_000).toISOString() },
    });
    if (recent >= MAX_RESET_LINKS) problem = 'Too many reset links asked for';
  }
  if (!problem) {
    const token = jwt.sign({ sub: String(user._id), typ: 'password-reset' }, resetLinkKey(user), {
      expiresIn: `${RESET_LINK_MINUTES}m`,
    });
    // After the #, so the link never reaches a server log.
    const url = `${primaryClientOrigin().replace(/\/$/, '')}/login#reset=${token}`;
    const { sent } = await sendPasswordResetEmail({ user, url, minutes: RESET_LINK_MINUTES });
    if (!sent) problem = 'The email could not be sent';
  }
  await writeAudit({
    actorId: user?._id || null,
    actorEmail: user?.email || String(email || '').slice(0, 200),
    action: 'USER.PASSWORD_RESET_LINK',
    ip,
    userAgent,
    requestId,
    result: problem ? 'FAILURE' : 'SUCCESS',
    message: problem || 'Reset link emailed',
  });
}

/** Sets a new password from an emailed link. */
export async function resetPasswordWithLink({ token, newPassword, ip, userAgent, requestId }) {
  const invalid = () =>
    new AppError('This link has expired or was already used. Ask for a new one.', 400, 'RESET_LINK_INVALID');
  const userId = jwt.decode(String(token || ''))?.sub;
  if (typeof userId !== 'string') throw invalid();
  const user = await User.findOne({ _id: userId, isDeleted: false, isActive: true });
  if (!user) throw invalid();
  try {
    const payload = jwt.verify(String(token), resetLinkKey(user), { algorithms: ['HS256'] });
    if (payload.typ !== 'password-reset') throw invalid();
  } catch {
    throw invalid();
  }
  if (typeof newPassword !== 'string' || newPassword.length < 12) {
    throw new AppError('New password must be at least 12 characters', 400, 'VALIDATION_ERROR');
  }
  await assertPasswordAllowed(newPassword);

  user.passwordHash = await bcrypt.hash(newPassword, 12);
  user.passwordChangedAt = new Date();
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  user.failedLoginAttempts = 0;
  user.lockUntil = null;
  // Without clearKeys a null is ignored on save and the old lock would stay.
  await user.save({ clearKeys: ['lockUntil'] });
  await RefreshToken.updateMany({ userId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
  const { invalidateAuthCache } = await import('../../middleware/auth.js');
  invalidateAuthCache(user._id);
  await writeAudit({
    actorId: user._id,
    actorEmail: user.email,
    action: 'USER.PASSWORD_RESET',
    ip,
    userAgent,
    requestId,
    message: 'Reset with an emailed link',
  });
  void notifyPasswordChanged(user);
}
