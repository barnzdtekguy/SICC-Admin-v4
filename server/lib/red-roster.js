'use strict';
const crypto = require('node:crypto');
const { config } = require('../config');
const { query, queryOn: run } = require('../db');
const { HttpError, str } = require('../http');
const { audit, auditTransaction } = require('./audit');
const { createSession } = require('./sessions');
const { normalizePhoneLogin } = require('./phone-login');
const { hashPin, verifyPinHash, isPin } = require('./quick-login');

const LEADER_SCOPE = '00000000-0000-4000-8000-000000000000';
const MAX_FAILURES = 5;
const hash = value => crypto.createHash('sha256').update(value).digest();
const tokenHash = token => hash(token);
const normalizedName = value => String(value || '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-NG');
const linkToken = id => crypto.createHmac('sha256', config.jwtSecret).update(`sicc:red-roster-link:v1:${id}`).digest('base64url');
const invalidLink = () => new HttpError(404, 'This sign-in link is unavailable.');
const noMatch = kind => new HttpError(403, kind === 'team' ? 'You do not belong to this team.' : 'Your details could not be verified.');
const invalidPin = () => new HttpError(401, 'Incorrect sign-in details or PIN.');
const pinLimit = () => new HttpError(429, 'Too many sign-in attempts. Try again later.');
const eventFor = (action, entityType, entityId, extra = {}) => ({ action: `red.${action}`, entity_type: entityType, entity_id: entityId, ...extra });

async function ensureLink(conn, kind, rosterTeamId, owner) {
  const scopeId = kind === 'leader' ? LEADER_SCOPE : rosterTeamId;
  let [row] = await run(conn, `SELECT * FROM red_roster_access_links
    WHERE scope_id = ? AND revoked_at IS NULL FOR UPDATE`, [scopeId]);
  if (!row) {
    const id = crypto.randomUUID();
    const token = linkToken(id);
    await run(conn, `INSERT INTO red_roster_access_links
      (id, kind, scope_id, roster_team_id, token_hash, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
    [id, kind, scopeId, kind === 'leader' ? null : rosterTeamId, tokenHash(token), owner]);
    [row] = await run(conn, 'SELECT * FROM red_roster_access_links WHERE id = ?', [id]);
  }
  return { id: row.id, kind, path: `/red/roster/${kind === 'leader' ? 'leader' : 'member'}#${linkToken(row.id)}` };
}

async function linkContext(conn, kind, token, lock = false) {
  if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw invalidLink();
  const [link] = await run(conn, `SELECT * FROM red_roster_access_links
    WHERE token_hash = ? AND kind = ?${lock ? ' FOR UPDATE' : ''}`, [tokenHash(token), kind]);
  if (!link || link.revoked_at) throw invalidLink();
  if (kind === 'leader') return { link, team: null };
  const [team] = await run(conn, `SELECT t.* FROM red_teams t JOIN red_roster_teams rt ON rt.id = t.roster_team_id
    WHERE rt.id = ?`, [link.roster_team_id]);
  if (!team || team.deactivated_at) throw invalidLink();
  return { link, team };
}

async function inspect(req, kind) {
  const { team } = await linkContext(null, kind, req.body?.token);
  if (kind === 'leader') return { kind, title: 'Leader sign-in' };
  const [rosterTeam] = await query('SELECT name FROM red_roster_teams WHERE id = ?', [team.roster_team_id]);
  const [leader] = await query('SELECT name FROM profiles WHERE id = ?', [team.leader_id]);
  return { kind, team_name: rosterTeam.name, leader_name: leader.name };
}

async function getLeaderLink(req) {
  const data = await auditTransaction(req, async conn => ({
    data: await ensureLink(conn, 'leader', null, req.profile.id),
    event: eventFor('leader_link_ready', 'red_roster_link', null),
  }));
  return data;
}

async function getOwnTeamLink(req) {
  const [membership] = await query('SELECT team_id FROM red_team_members WHERE profile_id = ?', [req.profile.id]);
  const [team] = membership ? await query('SELECT * FROM red_teams WHERE id = ?', [membership.team_id]) : [];
  if (!team?.roster_team_id || team.leader_id !== req.profile.id || team.deactivated_at) {
    throw new HttpError(403, 'Only the rostered team leader can manage this team link.');
  }
  return auditTransaction(req, async conn => ({
    data: await ensureLink(conn, 'team', team.roster_team_id, req.profile.id),
    event: eventFor('team_link_ready', 'red_roster_team', team.roster_team_id),
  }));
}

async function getOwnRoster(req) {
  const [team] = await query('SELECT roster_team_id FROM red_teams WHERE leader_id = ? AND deactivated_at IS NULL', [req.profile.id]);
  if (!team?.roster_team_id) throw new HttpError(403, 'Your team is not connected to the approved roster.');
  const entries = await query(`SELECT id, full_name, phone, role, review_status, review_reasons,
      linked_profile_id FROM red_roster_entries
    WHERE roster_team_id = ? AND role = 'member' ORDER BY source_key`, [team.roster_team_id]);
  await audit(req, eventFor('team_roster_viewed', 'red_roster_team', team.roster_team_id));
  return entries;
}

async function listRoster(req) {
  const teams = await query(`SELECT t.id, t.source_key, t.name, t.review_status, t.review_reasons,
      rt.id AS active_team_id, rt.deactivated_at, p.name AS leader_name
    FROM red_roster_teams t
    LEFT JOIN red_teams rt ON rt.roster_team_id = t.id
    LEFT JOIN profiles p ON p.id = rt.leader_id
    ORDER BY CAST(t.source_key AS UNSIGNED), t.id`);
  const entries = await query(`SELECT e.id, e.roster_team_id, e.full_name, e.prefix, e.phone, e.phone_login,
      e.role, e.review_status, e.review_reasons, e.linked_profile_id, p.is_active
    FROM red_roster_entries e LEFT JOIN profiles p ON p.id = e.linked_profile_id
    ORDER BY e.roster_team_id, e.role, e.full_name`);
  await audit(req, eventFor('roster_viewed', 'red_roster', null));
  return { teams, entries };
}

async function issueActivationCode(req, entryId) {
  const plaintext = crypto.randomBytes(24).toString('base64url');
  const entryCodeHash = hash(plaintext);
  return auditTransaction(req, async conn => {
    const [entry] = await run(conn, `SELECT e.*, t.id AS team_id FROM red_roster_entries e
      JOIN red_roster_teams t ON t.id = e.roster_team_id WHERE e.id = ? FOR UPDATE`, [entryId]);
    if (!entry) throw new HttpError(404, 'Roster entry not found.');
    if (entry.review_status !== 'ready') throw new HttpError(409, 'Resolve this roster entry before issuing an activation code.');
    if (entry.linked_profile_id) throw new HttpError(409, 'This roster entry already has an account.');

    if (req.profile.role === 'red_leader') {
      if (entry.role !== 'member') throw new HttpError(403, 'Team leaders can issue codes only for their own members.');
      const [team] = await run(conn, 'SELECT id FROM red_teams WHERE roster_team_id = ? AND leader_id = ? AND deactivated_at IS NULL', [entry.roster_team_id, req.profile.id]);
      if (!team) throw new HttpError(403, 'This roster entry is not in your team.');
    }

    await run(conn, `UPDATE red_roster_activation_codes SET expires_at = UTC_TIMESTAMP()
      WHERE roster_entry_id = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP()`, [entry.id]);
    const id = crypto.randomUUID();
    await run(conn, `INSERT INTO red_roster_activation_codes
      (id, roster_entry_id, code_hash, created_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP() + INTERVAL 24 HOUR)`,
    [id, entry.id, entryCodeHash, req.profile.id]);
    return {
      data: { code: plaintext, expires_in_hours: 24, entry_name: entry.full_name },
      event: eventFor('activation_code_issued', 'red_roster_entry', entry.id),
    };
  });
}

async function resolveEntry(req, entryId) {
  return auditTransaction(req, async conn => {
    const [entry] = await run(conn, 'SELECT * FROM red_roster_entries WHERE id = ? FOR UPDATE', [entryId]);
    if (!entry) throw new HttpError(404, 'Roster entry not found.');
    if (entry.linked_profile_id) throw new HttpError(409, 'Linked roster entries cannot be edited here.');
    const name = str(req.body?.name, { max: 160, required: true, field: 'Full name' });
    const role = req.body?.role;
    if (!['leader', 'member'].includes(role)) throw new HttpError(400, 'Choose a valid team role.');
    const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    const phone = rawPhone ? normalizePhoneLogin(rawPhone) : null;
    if (rawPhone && !phone) throw new HttpError(400, 'Enter a valid phone number or leave it blank.');
    const [duplicate] = phone ? await run(conn, `SELECT id FROM red_roster_entries
      WHERE phone_login = ? AND id <> ? LIMIT 1`, [phone, entry.id]) : [];
    if (duplicate) throw new HttpError(409, 'That phone number is assigned to another roster entry. Resolve the duplicate first.');
    await run(conn, `UPDATE red_roster_entries SET full_name = ?, normalized_name = ?, phone = ?, phone_login = ?,
      role = ?, review_status = 'ready', review_reasons = JSON_ARRAY(), updated_at = UTC_TIMESTAMP() WHERE id = ?`,
    [name, normalizedName(name), rawPhone || null, phone, role, entry.id]);
    await run(conn, `UPDATE red_roster_teams t SET review_status = 'ready', review_reasons = NULL, updated_at = UTC_TIMESTAMP()
      WHERE t.id = ?
        AND EXISTS (SELECT 1 FROM red_roster_entries e WHERE e.roster_team_id = t.id AND e.role = 'leader')
        AND NOT EXISTS (
          SELECT 1 FROM red_roster_entries e WHERE e.roster_team_id = t.id AND e.role = 'leader' AND e.review_status = 'review'
        )`, [entry.roster_team_id]);
    return {
      data: { id: entry.id, name, role, phone: rawPhone || null, review_status: 'ready' },
      event: eventFor('roster_entry_resolved', 'red_roster_entry', entry.id, { after: { name, role, phone: rawPhone || null } }),
    };
  });
}

function assertCredentialMatch(entry, name, phone, linkKind, linkTeamId) {
  if (!entry || entry.review_status !== 'ready' || entry.linked_profile_id || entry.role !== (linkKind === 'leader' ? 'leader' : 'member')) return false;
  if (normalizedName(name) !== entry.normalized_name) return false;
  if (linkKind === 'team' && entry.roster_team_id !== linkTeamId) return false;
  if (entry.phone_login) return normalizePhoneLogin(phone) === entry.phone_login;
  return !phone;
}

async function activate(req, kind) {
  const name = str(req.body?.name, { max: 160, required: true, field: 'Full name' });
  const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
  const code = typeof req.body?.activation_code === 'string' ? req.body.activation_code.trim() : '';
  const pin = req.body?.pin;
  const confirmPin = req.body?.confirm_pin;
  if (!code || code.length > 80) throw noMatch(kind);
  if (!isPin(pin) || !isPin(confirmPin)) throw new HttpError(400, 'Enter a four-digit PIN in both fields.');
  if (pin !== confirmPin) throw new HttpError(400, 'Your PINs do not match.');
  const result = await auditTransaction(req, async conn => {
    const { link, team } = await linkContext(conn, kind, req.body?.token, true);
    const [activation] = await run(conn, `SELECT c.id AS activation_id, c.roster_entry_id, c.code_hash, c.expires_at,
        c.used_at, e.*, e.id AS entry_id, e.roster_team_id AS entry_team_id
      FROM red_roster_activation_codes c JOIN red_roster_entries e ON e.id = c.roster_entry_id
      WHERE c.code_hash = ? AND c.used_at IS NULL AND c.expires_at > UTC_TIMESTAMP() FOR UPDATE`, [hash(code)]);
    if (!activation || !assertCredentialMatch({
      ...activation, id: activation.entry_id, roster_team_id: activation.entry_team_id,
    }, name, phone, kind, team?.roster_team_id)) throw noMatch(kind);
    if (kind === 'team' && link.roster_team_id !== activation.entry_team_id) throw noMatch(kind);
    const [existingPhone] = activation.phone_login
      ? await run(conn, 'SELECT id FROM profiles WHERE phone_login = ? LIMIT 1 FOR UPDATE', [activation.phone_login])
      : [];
    if (existingPhone) throw new HttpError(409, 'This phone number is already linked to an account. Ask an administrator to review the roster.');

    const profileId = crypto.randomUUID();
    const profileRole = activation.role === 'leader' ? 'red_leader' : 'red_member';
    const avatar = activation.full_name.split(/\s+/).map(part => part[0]).join('').toUpperCase().slice(0, 2);
    await run(conn, `INSERT INTO profiles
      (id, username, name, email, password_hash, phone, phone_login, role, avatar, last_login_at, red_login_pin_hash)
      VALUES (?, NULL, ?, NULL, NULL, ?, ?, ?, ?, UTC_TIMESTAMP(), ?)`,
    [profileId, activation.full_name, activation.phone, activation.phone_login, profileRole, avatar,
      await hashPin(profileId, pin)]);

    let teamId;
    if (kind === 'leader') {
      const [settings] = await run(conn, 'SELECT team_size FROM red_settings WHERE id = 1');
      const [rosterCount] = await run(conn, 'SELECT COUNT(*) AS count FROM red_roster_entries WHERE roster_team_id = ?', [activation.entry_team_id]);
      teamId = activation.entry_team_id;
      const [existingTeam] = await run(conn, 'SELECT id FROM red_teams WHERE roster_team_id = ? FOR UPDATE', [teamId]);
      if (existingTeam) throw new HttpError(409, 'This roster team already has a leader account.');
      await run(conn, `INSERT INTO red_teams (id, leader_id, roster_team_id, seat_limit, created_at)
        VALUES (?, ?, ?, ?, UTC_TIMESTAMP())`, [teamId, profileId, teamId, Math.max(settings.team_size, Number(rosterCount.count))]);
      await ensureLink(conn, 'team', teamId, profileId);
    } else {
      teamId = team.id;
      const members = await run(conn, 'SELECT profile_id FROM red_team_members WHERE team_id = ? FOR UPDATE', [teamId]);
      if (members.length >= team.seat_limit) throw new HttpError(409, 'This team is full.');
    }
    await run(conn, 'INSERT INTO red_team_members (profile_id, team_id, joined_at) VALUES (?, ?, UTC_TIMESTAMP())', [profileId, teamId]);
    await run(conn, 'UPDATE red_roster_entries SET linked_profile_id = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?', [profileId, activation.entry_id]);
    await run(conn, 'UPDATE red_roster_activation_codes SET used_at = UTC_TIMESTAMP() WHERE id = ?', [activation.activation_id]);
    const [profile] = await run(conn, 'SELECT * FROM profiles WHERE id = ?', [profileId]);
    const session = await createSession(profile, { ip: req.ip, userAgent: req.get('user-agent') }, conn);
    return {
      data: { profile, session, teamId, role: activation.role },
      event: eventFor(`${activation.role}_activated`, 'red_roster_entry', activation.entry_id, {
        actor: { id: profile.id, name: profile.name, role: profile.role }, after: { team_id: teamId },
      }),
    };
  });
  return result;
}

function attemptKey(kind, teamId, name) {
  return crypto.createHmac('sha256', config.jwtSecret)
    .update(`red-roster-login:${kind}:${teamId || 'leaders'}:${normalizedName(name)}`).digest();
}

async function lockAttempts(conn, key) {
  await run(conn, `INSERT INTO red_roster_login_attempts (identity_hash, expires_at)
    VALUES (?, UTC_TIMESTAMP() + INTERVAL 1 HOUR)
    ON DUPLICATE KEY UPDATE failures = IF(expires_at <= UTC_TIMESTAMP(), 0, failures),
      expires_at = IF(expires_at <= UTC_TIMESTAMP(), VALUES(expires_at), expires_at)`, [key]);
  const [row] = await run(conn, 'SELECT failures FROM red_roster_login_attempts WHERE identity_hash = ? FOR UPDATE', [key]);
  return Number(row.failures);
}

async function login(req, kind) {
  const name = str(req.body?.name, { max: 160, required: true, field: 'Full name' });
  const pin = req.body?.pin;
  if (!isPin(pin)) throw invalidPin();
  const phone = typeof req.body?.phone === 'string' && req.body.phone.trim() ? normalizePhoneLogin(req.body.phone) : null;
  if (req.body?.phone && !phone) throw invalidPin();

  const outcome = await auditTransaction(req, async conn => {
    const { link, team } = await linkContext(conn, kind, req.body?.token, true);
    const key = attemptKey(kind, team?.roster_team_id, name);
    const failures = await lockAttempts(conn, key);
    if (failures >= MAX_FAILURES) return { data: { error: pinLimit() } };
    const role = kind === 'leader' ? 'leader' : 'member';
    const candidates = await run(conn, `SELECT e.id AS roster_entry_id, e.phone_login, e.roster_team_id,
        p.*, t.deactivated_at
      FROM red_roster_entries e JOIN profiles p ON p.id = e.linked_profile_id
      LEFT JOIN red_teams t ON t.roster_team_id = e.roster_team_id
      WHERE e.normalized_name = ? AND e.role = ? AND p.is_active = 1`,
    [normalizedName(name), role]);
    let match = null;
    for (const candidate of candidates) {
      if (kind === 'team' && candidate.roster_team_id !== link.roster_team_id) continue;
      if (kind === 'leader' && candidate.roster_team_id !== null && candidate.role !== 'red_leader') continue;
      if (kind === 'team' && candidate.deactivated_at) continue;
      if (phone && candidate.phone_login !== phone) continue;
      if (candidate.phone_login && phone && candidate.phone_login !== phone) continue;
      if (await verifyPinHash(candidate.id, pin, candidate.red_login_pin_hash)) {
        if (match) { match = null; break; }
        match = candidate;
      }
    }
    if (!match) {
      await run(conn, `UPDATE red_roster_login_attempts SET failures = failures + 1,
        expires_at = IF(failures + 1 >= ?, UTC_TIMESTAMP() + INTERVAL 1 HOUR, expires_at)
        WHERE identity_hash = ?`, [MAX_FAILURES, key]);
      return { data: { error: kind === 'team' ? noMatch(kind) : invalidPin() } };
    }
    if (match.role !== (kind === 'leader' ? 'red_leader' : 'red_member')) return { data: { error: invalidPin() } };
    await run(conn, 'DELETE FROM red_roster_login_attempts WHERE identity_hash = ?', [key]);
    await run(conn, 'UPDATE profiles SET last_login_at = UTC_TIMESTAMP() WHERE id = ?', [match.id]);
    if (match.mfa_enabled) {
      return {
        data: { profile: match, teamId: match.roster_team_id },
        event: eventFor('roster_login_challenge', 'profile', match.id, { actor: { id: match.id, name: match.name, role: match.role } }),
      };
    }
    const session = await createSession(match, { ip: req.ip, userAgent: req.get('user-agent') }, conn);
    return {
      data: { profile: match, session, teamId: match.roster_team_id },
      event: eventFor('roster_login', 'profile', match.id, { actor: { id: match.id, name: match.name, role: match.role } }),
    };
  });
  if (outcome.error) throw outcome.error;
  return outcome;
}

module.exports = {
  getLeaderLink, getOwnTeamLink, getOwnRoster, listRoster, issueActivationCode, resolveEntry, inspect, activate, login,
};
