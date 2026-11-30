'use strict';
const { queryOn: run } = require('../db');
const { HttpError } = require('../http');
const { auditTransaction } = require('./audit');
const { hmac } = require('./crypto');
const { normalizePhoneLogin } = require('./phone-login');
const { hashPin, verifyPinHash, isPin } = require('./quick-login');

const INVALID_PIN = 'Incorrect phone number or PIN.';
const PIN_LIMIT = 'Too many PIN attempts. Try again later.';
const MAX_FAILURES = 5;
const dummyHash = `s1:${Buffer.alloc(16).toString('base64url')}:${Buffer.alloc(32).toString('base64url')}`;
const pinOwner = id => `red-login:${id}`;
const accountKey = phone => Buffer.from(hmac('red-login-pin-attempts', phone), 'base64url');
const phoneNumber = value => typeof value === 'string' && value.length <= 40 ? normalizePhoneLogin(value) : null;

async function accountForPhone(conn, phone) {
  const accounts = await run(conn, `SELECT * FROM profiles WHERE phone_login = ?
    AND role IN ('red_leader', 'red_member') LIMIT 2 FOR UPDATE`, [phone]);
  if (accounts.length !== 1) return null;
  // Imported profiles may still have a contact number without a canonical login key.
  const unresolved = await run(conn, `SELECT phone, username FROM profiles WHERE phone_login IS NULL
    AND role IN ('red_leader', 'red_member') AND (phone IS NOT NULL OR username IS NOT NULL)`);
  if (unresolved.some(row => (normalizePhoneLogin(row.phone) || normalizePhoneLogin(row.username)) === phone)) return null;
  return accounts[0];
}

async function lockAttempts(conn, key) {
  await run(conn, `INSERT INTO red_login_pin_attempts (phone_hash, expires_at) VALUES (?, UTC_TIMESTAMP() + INTERVAL 1 HOUR)
    ON DUPLICATE KEY UPDATE failures = IF(expires_at <= UTC_TIMESTAMP(), 0, failures),
    expires_at = IF(expires_at <= UTC_TIMESTAMP(), VALUES(expires_at), expires_at)`, [key]);
  const [bucket] = await run(conn, 'SELECT failures FROM red_login_pin_attempts WHERE phone_hash = ? FOR UPDATE', [key]);
  return bucket.failures;
}

async function recordFailure(conn, key, failures) {
  await run(conn, `UPDATE red_login_pin_attempts SET failures = ?,
    expires_at = IF(? = ?, UTC_TIMESTAMP() + INTERVAL 1 HOUR, expires_at) WHERE phone_hash = ?`,
  [failures + 1, failures + 1, MAX_FAILURES, key]);
}

const clearAttempts = (conn, key) => run(conn, 'DELETE FROM red_login_pin_attempts WHERE phone_hash = ?', [key]);

async function verifyLoginPin(req) {
  const { pin } = req.body || {};
  const phone = phoneNumber(req.body?.phone);
  if (!phone || !isPin(pin)) throw new HttpError(401, INVALID_PIN);
  const key = accountKey(phone);
  return auditTransaction(req, async conn => {
    const failures = await lockAttempts(conn, key);
    if (failures >= MAX_FAILURES) return { data: { error: new HttpError(429, PIN_LIMIT) } };
    const profile = await accountForPhone(conn, phone);
    const hash = profile?.is_active && !profile.must_change_password ? profile.red_login_pin_hash : null;
    const match = await verifyPinHash(pinOwner(profile?.id), pin, hash || dummyHash);
    if (!hash || !match) {
      await recordFailure(conn, key, failures);
      return { data: { error: new HttpError(401, INVALID_PIN) } };
    }
    await clearAttempts(conn, key);
    return { data: { profile } };
  });
}

async function saveLoginPin(req) {
  const { currentPin, pin, confirmPin } = req.body || {};
  if (!isPin(pin) || !isPin(confirmPin)) throw new HttpError(400, 'Enter four digits in both PIN fields.');
  if (pin !== confirmPin) throw new HttpError(400, 'Your PINs do not match.');
  const phone = phoneNumber(req.profile.phone_login);
  const phoneError = () => new HttpError(409, 'Ask the church to confirm a unique phone number for your Operation R.E.D. account before setting a Login PIN.');
  if (!phone) throw phoneError();
  const key = accountKey(phone);
  return auditTransaction(req, async conn => {
    const failures = await lockAttempts(conn, key);
    const profile = await accountForPhone(conn, phone);
    if (!profile?.is_active || profile.id !== req.profile.id) throw phoneError();
    const [session] = await run(conn, `SELECT id FROM sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL
      AND expires_at > UTC_TIMESTAMP() FOR UPDATE`, [req.session.id, profile.id]);
    if (!session) throw new HttpError(401, 'Your session has ended. Please sign in again.');
    const changing = Boolean(profile.red_login_pin_hash);
    if (changing) {
      if (!isPin(currentPin)) throw new HttpError(400, 'Enter your current four-digit Login PIN.');
      if (failures >= MAX_FAILURES) return { data: { error: new HttpError(429, PIN_LIMIT) } };
      if (!(await verifyPinHash(pinOwner(profile.id), currentPin, profile.red_login_pin_hash))) {
        await recordFailure(conn, key, failures);
        return { data: { error: new HttpError(400, 'The current Login PIN is incorrect.') } };
      }
      if (pin === currentPin) throw new HttpError(400, 'Choose a different Login PIN.');
    }
    const hash = await hashPin(pinOwner(profile.id), pin);
    await run(conn, 'UPDATE profiles SET red_login_pin_hash = ? WHERE id = ?', [hash, profile.id]);
    await run(conn, 'UPDATE red_invite_responses SET retry_hash = NULL, retry_session_id = NULL WHERE profile_id = ?', [profile.id]);
    if (changing) await run(conn, `UPDATE sessions SET revoked_at = UTC_TIMESTAMP(), revoked_reason = 'red_login_pin_changed'
      WHERE user_id = ? AND id <> ? AND revoked_at IS NULL`, [profile.id, req.session.id]);
    await clearAttempts(conn, key);
    return {
      data: { profile: { ...profile, red_login_pin_hash: hash } },
      event: { action: changing ? 'auth.red_login_pin_changed' : 'auth.red_login_pin_set', entity_type: 'profile', entity_id: profile.id },
    };
  });
}

module.exports = { PIN_LIMIT, verifyLoginPin, saveLoginPin };
