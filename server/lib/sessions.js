'use strict';
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { query, queryOn } = require('../db');
const { config } = require('../config');
const { credentialState, utcMillis } = require('./auth-policy');

const sqlTime = date => new Date(date).toISOString().slice(0, 19).replace('T', ' ');
const COOKIE_NAME = config.isProd ? '__Host-sicc_session' : 'sicc_session';

function cookieOptions(maxAgeSeconds) {
  return { httpOnly: true, secure: config.isProd, sameSite: 'strict', path: '/', maxAge: maxAgeSeconds * 1000 };
}

const signSession = (userId, id, ttl) => jwt.sign({ sub: userId, sid: id }, config.jwtSecret, { algorithm: 'HS256', expiresIn: ttl });

function resumeSession(userId, session) {
  const ttl = Math.floor(utcMillis(session.expires_at) / 1000) - Math.floor(Date.now() / 1000);
  if (!(ttl > 0)) return null;
  return { ...session, token: signSession(userId, session.id, ttl), ttl };
}

async function createSession(profile, { remember = false, ip = null, userAgent = null, mfaPassed = false, quickDeviceId = null, fullAuth = true } = {}, connection = null) {
  const id = crypto.randomUUID();
  const ttl = remember ? config.session.rememberSeconds : config.session.ttlSeconds;
  const expires = new Date(Date.now() + ttl * 1000);
  const full_auth_at = quickDeviceId || !fullAuth ? null : sqlTime(Date.now());
  const sql = 'INSERT INTO sessions (id, user_id, remember, mfa_passed, ip, user_agent, expires_at, full_auth_at, quick_device_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
  const values = [id, profile.id, remember ? 1 : 0, mfaPassed ? 1 : 0, ip ? String(ip).slice(0, 64) : null, userAgent ? String(userAgent).slice(0, 255) : null, sqlTime(expires), full_auth_at, quickDeviceId];
  if (connection) await connection.execute(sql, values);
  else await query(sql, values);
  return { id, token: signSession(profile.id, id, ttl), ttl, expires, expires_at: sqlTime(expires), remember, full_auth_at, mfa_passed: mfaPassed };
}

const verifyToken = token => jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });

function signChallenge(profile, remember, method) {
  return jwt.sign({
    sub: profile.id, purpose: 'mfa', rem: remember ? 1 : 0, state: credentialState(profile, method).toString('base64url'),
    ...(method && { method }),
  }, config.jwtSecret, { algorithm: 'HS256', expiresIn: 300 });
}
function verifyChallenge(token) {
  const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  if (payload.purpose !== 'mfa') throw new jwt.JsonWebTokenError('wrong token purpose');
  return payload;
}

const revokeSession = (id, reason = 'logout') => query('UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL', [reason, id]);
async function revokeTrustedDevices(userId, reason, connection = null, exceptId = null) {
  await queryOn(connection, 'UPDATE quick_login_devices SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL', [userId]);
  await queryOn(connection, `UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP, revoked_reason = ?
    WHERE user_id = ? AND quick_device_id IS NOT NULL AND revoked_at IS NULL AND id <> ?`, [reason, userId, exceptId || '']);
}

const trustRevocationReasons = new Set(['password_changed', 'password_reset', 'mfa_enabled', 'mfa_reset', 'role_changed', 'deactivated']);
async function revokeAllForUser(userId, exceptId = null, reason = 'revoked') {
  await query('UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL AND id <> ?', [reason, userId, exceptId || '']);
  if (trustRevocationReasons.has(reason)) await revokeTrustedDevices(userId, reason, null, exceptId);
}
const listSessions = userId => query(
  'SELECT id, remember, ip, user_agent, created_at, last_seen_at, expires_at FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP ORDER BY last_seen_at DESC', [userId]);
const purgeOldSessions = () => query('DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 30 DAY)) OR expires_at < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 30 DAY)');

module.exports = { COOKIE_NAME, cookieOptions, resumeSession, createSession, verifyToken, signChallenge, verifyChallenge, revokeSession, revokeAllForUser, revokeTrustedDevices, listSessions, purgeOldSessions };
