'use strict';
const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const h = require('./helpers');
const { query } = require('../db');
const totp = require('../lib/totp');

const adminRoutes = '/red/leader-invites';
const leaderInvite = '/public/red/leader-invites';
const teamInvite = '/public/red/team-invites';
const tokenOf = data => data.path.split('#')[1];
const newPhone = () => `080${crypto.randomInt(10000000, 100000000)}`;
const details = (name, extra = {}) => ({ name, phone: newPhone(), ...extra });
const accept = (agent, prefix, token, fields) => h.api(agent, 'post', `${prefix}/accept`, { token, ...fields });
const inspect = (agent, prefix, token) => h.api(agent, 'post', `${prefix}/inspect`, { token });
const dataOf = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const invalidShape = res => { assert.equal(res.status, 404); return { error: res.body.error, code: res.body.code }; };

let app, admin, bishop, leader, member, leaderInfo, memberInfo, team;
const guest = () => h.request.agent(app);
const generate = async (capacity, manager = admin) => dataOf(await h.api(manager, 'post', adminRoutes, capacity === undefined ? {} : { capacity }), 201);
before(async () => {
  app = await h.setup();
  admin = await h.loginAgent(await h.makeUser('admin'));
  bishop = await h.loginAgent(await h.makeUser('bishop'));
});
after(h.close);

test('manage settings with equal permissions and keep the approved campaign dates', async () => {
  const settings = dataOf(await h.api(admin, 'get', '/red/settings'));
  assert.deepEqual(dataOf(await h.api(bishop, 'get', '/red/settings')), settings);
  assert.deepEqual(settings, {
    goal: 3000, monthly_target: 3, team_size: 5, campaign_start: '2026-11-20', campaign_end: '2027-04-22',
    final_report_opens: '2027-04-22', report_open_day: 25, report_close_day: 5,
    leader_expiry_hours: 48, leader_link_capacity: 10, member_expiry_days: 7,
  });
  assert.equal((await h.api(admin, 'patch', '/red/settings', { final_report_opens: '2027-04-21' })).status, 400);
  const changed = dataOf(await h.api(bishop, 'patch', '/red/settings', { monthly_target: 4 }));
  assert.equal(changed.monthly_target, 4);
  assert.equal(dataOf(await h.api(admin, 'patch', '/red/settings', { monthly_target: 3 })).monthly_target, 3);
  assert.equal((await h.api(admin, 'post', adminRoutes, { capacity: 2 })).status, 400);
});

test('shared staff contact numbers remain valid and cannot be used for R.E.D. signup', async () => {
  const phone = newPhone();
  for (const format of [phone, `+234 ${phone.slice(1)}`]) {
    const createStaff = { name: 'Church Staff', email: `staff-${h.uniq()}@test.local`, role: 'pastor', phone: format, password: h.PASSWORD };
    const staff = dataOf(await h.api(admin, 'post', '/profiles', createStaff), 201);
    assert.equal(staff.phone, format);
    assert.equal(staff.phone_login, undefined);
    assert.equal(staff.red_phone_login, undefined);
  }
  const invite = await generate(1);
  const duplicate = await accept(guest(), leaderInvite, tokenOf(invite), details('New Leader', { phone }));
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, 'red_account_unavailable');
  assert.equal(dataOf(await h.api(admin, 'get', `${adminRoutes}/${invite.id}`)).used, 0);
});

test('leader invites hash tokens, count declines, and grant the final place only once', async () => {
  const defaultInvite = await generate(undefined, bishop);
  assert.equal(defaultInvite.capacity, 10);
  const invitation = await generate(1);
  const token = tokenOf(invitation);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  const [row] = await query('SELECT token_hash, TIMESTAMPDIFF(HOUR, created_at, expires_at) AS hours FROM red_invites WHERE id = ?', [invitation.id]);
  assert.equal(row.hours, 48);
  assert.deepEqual(row.token_hash, crypto.createHash('sha256').update(token).digest());
  assert.equal((await guest().post(`/api${leaderInvite}/inspect`).send({ token })).status, 403);
  assert.equal((await guest().post(`/api${leaderInvite}/inspect`).set('X-SICC-Client', 'web').set('Origin', 'https://untrusted.test').send({ token })).status, 403);
  assert.deepEqual(dataOf(await inspect(guest(), leaderInvite, token)), { kind: 'leader' });
  assert.deepEqual(dataOf(await h.api(guest(), 'post', `${leaderInvite}/decline`, { token })), { recorded: true });
  assert.equal((await accept(guest(), leaderInvite, token, { phone: newPhone() })).status, 400);
  assert.equal((await accept(guest(), leaderInvite, token, { name: 'Ada Leader' })).status, 400);
  assert.equal((await accept(guest(), teamInvite, token, details('Ada Leader'))).status, 404);

  const candidates = [guest(), guest()];
  const forms = ['Ada Leader', 'Bola Leader'].map(name => details(name, { role: 'bishop', team_id: 'untrusted', retry_token: crypto.randomUUID() }));
  const results = await Promise.all(candidates.map((agent, index) => accept(agent, leaderInvite, token, forms[index])));
  assert.deepEqual(results.map(res => res.status).sort(), [201, 404], JSON.stringify(results.map(res => res.body)));
  const winner = results.findIndex(res => res.status === 201);
  leader = candidates[winner];
  leaderInfo = { ...dataOf(results[winner], 201).profile, localPhone: forms[winner].phone };
  assert.equal(leaderInfo.role, 'red_leader');
  assert.equal(leaderInfo.email, null);
  assert.deepEqual(dataOf(results[winner], 201).restrictions, []);
  const restored = dataOf(await h.api(leader, 'get', '/auth/me'));
  assert.equal(restored.profile.id, leaderInfo.id);
  assert.deepEqual(restored.restrictions, []);
  assert.equal(restored.quick_login.passwordless, true);
  assert.equal(dataOf(await h.api(leader, 'get', '/red/dashboard')).current, 0);
  const retriedLeader = guest();
  assert.equal(dataOf(await accept(retriedLeader, leaderInvite, token, forms[winner])).profile.id, leaderInfo.id);
  assert.equal(dataOf(await h.api(retriedLeader, 'get', '/auth/sessions')).length, 1);
  const [profile] = await query('SELECT phone, password_hash FROM profiles WHERE id = ?', [leaderInfo.id]);
  assert.equal(profile.phone, `+234${leaderInfo.localPhone.slice(1)}`);
  assert.equal(profile.password_hash, null);
  team = dataOf(await h.api(leader, 'get', '/red/team'));
  assert.equal(team.joined, 1);
  assert.equal(team.seat_limit, 5);
  assert.equal(team.members[0].id, leaderInfo.id);
  const result = dataOf(await h.api(bishop, 'get', `${adminRoutes}/${invitation.id}`));
  assert.equal(result.status, 'Full');
  assert.equal(result.used, 1);
  assert.equal(result.declines, 1);
  assert.equal(result.joined[0].name, leaderInfo.name);
  assert.ok(result.joined[0].responded_at);
  assert.equal(result.path, undefined);

  const expired = await generate(5);
  await query('UPDATE red_invites SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND) WHERE id = ?', [expired.id]);
  const revoked = await generate(5);
  dataOf(await h.api(bishop, 'post', `${adminRoutes}/${revoked.id}/revoke`));
  const same = invalidShape(await inspect(guest(), leaderInvite, 'x'.repeat(43)));
  for (const unavailable of [invitation, expired, revoked]) {
    assert.deepEqual(invalidShape(await inspect(guest(), leaderInvite, tokenOf(unavailable))), same);
    assert.deepEqual(invalidShape(await accept(guest(), leaderInvite, tokenOf(unavailable), details('Another Leader'))), same);
  }
  const replacement = dataOf(await h.api(admin, 'post', `${adminRoutes}/${defaultInvite.id}/regenerate`, {}), 201);
  assert.equal(replacement.capacity, 10);
  assert.notEqual(replacement.path, defaultInvite.path);
  assert.deepEqual(invalidShape(await inspect(guest(), leaderInvite, tokenOf(defaultInvite))), same);
  const duplicate = await accept(guest(), leaderInvite, tokenOf(replacement), details('Other Leader', { phone: `+234 ${leaderInfo.localPhone.slice(1)}` }));
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
  assert.equal(duplicate.body.code, 'red_account_unavailable');
  assert.equal(dataOf(await h.api(admin, 'get', `${adminRoutes}/${replacement.id}`)).used, 0);
});

test('join belongs to the link’s team, rotation invalidates the old link, and four joins fill a team', async () => {
  const initial = dataOf(await h.api(leader, 'get', '/red/team/join-link'));
  assert.equal(initial.capacity, 4);
  const [row] = await query('SELECT TIMESTAMPDIFF(DAY, created_at, expires_at) AS days FROM red_invites WHERE id = ?', [initial.id]);
  assert.equal(row.days, 7);
  const token = tokenOf(initial);
  const expiringTeamLeader = guest();
  const extra = await generate(1);
  dataOf(await accept(expiringTeamLeader, leaderInvite, tokenOf(extra), details('Independent Leader')), 201);
  const otherLink = dataOf(await h.api(expiringTeamLeader, 'get', '/red/team/join-link'));
  await query('UPDATE red_invites SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND) WHERE id = ?', [otherLink.id]);
  const same = invalidShape(await inspect(guest(), teamInvite, 'x'.repeat(43)));
  assert.deepEqual(invalidShape(await inspect(guest(), teamInvite, tokenOf(otherLink))), same);
  assert.deepEqual(invalidShape(await accept(guest(), teamInvite, tokenOf(otherLink), details('Expired Member'))), same);
  assert.deepEqual(dataOf(await inspect(guest(), teamInvite, token)),
    { kind: 'member', leader_name: leaderInfo.name, joined: 1, seat_limit: 5 });
  member = guest();
  const fields = details('Chioma Member', { team_id: 'another-team', role: 'admin', retry_token: crypto.randomUUID() });
  const memberAttempts = [member, guest()];
  const results = await Promise.all(memberAttempts.map(agent => accept(agent, teamInvite, token, fields)));
  assert.deepEqual(results.map(res => res.status).sort(), [200, 201], JSON.stringify(results.map(res => res.body)));
  memberInfo = dataOf(results[0], results[0].status).profile;
  assert.equal(results[1].body.data.profile.id, memberInfo.id);
  assert.deepEqual(results[0].body.data.restrictions, []);
  assert.equal(memberInfo.role, 'red_member');
  assert.equal(memberInfo.email, null);
  assert.equal(dataOf(await h.api(member, 'get', '/red/dashboard')).current, 0);
  assert.deepEqual(dataOf(await h.api(member, 'get', '/red/team')), {
    id: team.id, leader_name: leaderInfo.name, joined: 2, seat_limit: 5, deactivated_at: null, roster_team_id: null,
  });
  const retryAsGuest = await accept(guest(), teamInvite, token, { ...fields, retry_token: crypto.randomUUID() });
  assert.equal(retryAsGuest.status, 409);
  assert.equal(retryAsGuest.headers['set-cookie'], undefined);
  const duplicate = await accept(guest(), teamInvite, token, details('Another Person', { phone: leaderInfo.localPhone }));
  assert.equal(duplicate.status, 409);
  const replacement = dataOf(await h.api(leader, 'post', '/red/team/join-link', { team_id: 'another-team' }), 201);
  assert.equal(replacement.capacity, 3);
  assert.deepEqual(invalidShape(await inspect(guest(), teamInvite, token)), same);
  assert.deepEqual(invalidShape(await accept(guest(), teamInvite, token, fields)), same);
  const activeToken = tokenOf(replacement);
  for (const name of ['David Member', 'Ebuka Member']) dataOf(await accept(guest(), teamInvite, activeToken, details(name)), 201);
  const final = await Promise.all(['Favour Member', 'Grace Member'].map(name => accept(guest(), teamInvite, activeToken, details(name))));
  assert.deepEqual(final.map(res => res.status).sort(), [201, 404], JSON.stringify(final.map(res => res.body)));
  const full = dataOf(await h.api(leader, 'get', '/red/team'));
  assert.equal(full.joined, 5);
  assert.equal(full.members.length, 5);
  assert.deepEqual(invalidShape(await inspect(guest(), teamInvite, activeToken)), same);
  assert.equal((await h.api(leader, 'post', '/red/team/join-link')).status, 409);
  const phone = `+234 ${fields.phone.slice(1, 4)}-${fields.phone.slice(4)}`;
  assert.equal((await h.api(guest(), 'post', '/auth/login', { identifier: phone, password: h.PASSWORD })).status, 401);
  assert.equal((await h.api(member, 'get', '/red/team/join-link')).status, 403);
  assert.equal((await h.api(member, 'post', '/red/team/join-link')).status, 403);
  assert.equal((await h.api(leader, 'post', `/red/admin/teams/${team.id}/deactivate`)).status, 403);
  assert.equal((await h.api(admin, 'patch', `/profiles/${leaderInfo.id}`, { role: 'pastor' })).status, 404);
});

const privateChurchRoutes = {
  get: ['/profiles', '/directory', '/members', '/members/id', '/members/id/timeline', '/search?q=name', '/follow-ups',
    '/attendance', '/corrections', '/programmes', '/checkin/session', '/programme-attendance-records', '/meta/departments',
    '/meta/kdf-areas', '/activity-logs', '/audit', '/audit/verify', '/assignments', '/sms-config', '/messages/status', '/messages/log',
    '/reports/overview', '/exports/members.csv', '/exports/attendance.csv', '/exports/audit.csv', '/reports/submitted', '/brief'],
  post: ['/profiles', '/profiles/id/reset-password', '/profiles/id/reset-mfa', '/profiles/id/unlock', '/members', '/members/id/restore',
    '/members/id/anonymize', '/follow-ups', '/attendance', '/attendance/id/verify', '/corrections', '/corrections/id/approve',
    '/corrections/id/reject', '/programmes', '/programme-attendance-records', '/activity-logs', '/assignments', '/messages/sms',
    '/messages/whatsapp', '/reports/submit', '/notifications/read-all'],
  patch: ['/profiles/id', '/members/id', '/follow-ups/id', '/attendance/id', '/programmes/id', '/assignments/id'],
  delete: ['/profiles/id', '/members/id', '/assignments/id'],
  put: ['/sms-config'],
};

test('leaders and members can enroll and sign in on another browser with a Login PIN', async () => {
  const login = (agent, phone, pin, ip = '198.51.100.10') => h.api(agent, 'post', '/auth/red-pin/login', { phone, pin }).set('X-Forwarded-For', ip);
  const save = (agent, pin, extra = {}) => h.api(agent, 'post', '/auth/red-pin', { pin, confirmPin: pin, ...extra });
  assert.equal((await save(admin, '4168')).status, 403);

  const legacyDuplicate = await h.makeUser('red_member');
  await query('UPDATE profiles SET phone = ? WHERE id = ?', [leaderInfo.localPhone, legacyDuplicate.id]);
  assert.equal((await save(leader, '4168')).status, 409);
  await query('UPDATE profiles SET phone = NULL WHERE id = ?', [legacyDuplicate.id]);

  const sessions = [];
  for (const [agent, profile, pin] of [[leader, leaderInfo, '4168'], [member, memberInfo, '0372']]) {
    assert.equal((await save(agent, pin, { confirmPin: '2391' })).status, 400);
    assert.equal(dataOf(await save(agent, pin)).profile.red_login_pin_configured, true);
    const [stored] = await query('SELECT red_login_pin_hash, quick_pin_hash FROM profiles WHERE id = ?', [profile.id]);
    assert.match(stored.red_login_pin_hash, /^s1:/);
    assert.equal(stored.quick_pin_hash, null);

    const fresh = guest();
    const localPhone = `0${profile.phone.slice(4)}`;
    const signedIn = dataOf(await login(fresh, localPhone, pin));
    assert.equal(signedIn.profile.id, profile.id);
    assert.equal(signedIn.profile.role, profile.role);
    assert.equal(signedIn.profile.red_login_pin_hash, undefined);
    assert.deepEqual(signedIn.restrictions, []);
    assert.equal(dataOf(await h.api(fresh, 'get', '/red/team')).id, team.id);
    assert.equal(dataOf(await h.api(fresh, 'get', '/red/dashboard')).current, 0);
    sessions.push(fresh);
  }

  await query('UPDATE profiles SET phone = ? WHERE id = ?', [leaderInfo.localPhone, legacyDuplicate.id]);
  assert.equal((await login(guest(), leaderInfo.phone, '4168')).status, 401);
  await query('UPDATE profiles SET phone = NULL WHERE id = ?', [legacyDuplicate.id]);
  assert.equal((await save(leader, '7251')).status, 400);
  assert.equal((await save(leader, '7251', { currentPin: '9999' })).status, 400);
  assert.equal(dataOf(await save(leader, '7251', { currentPin: '4168' })).profile.red_login_pin_configured, true);
  assert.equal((await h.api(sessions[0], 'get', '/auth/me')).status, 401);
  assert.equal((await login(guest(), leaderInfo.phone, '4168')).status, 401);
  assert.equal(dataOf(await login(guest(), leaderInfo.phone, '7251')).profile.id, leaderInfo.id);

  const { secret } = dataOf(await h.api(leader, 'post', '/auth/mfa/setup', {}));
  dataOf(await h.api(leader, 'post', '/auth/mfa/enable', { code: totp.hotp(secret, totp.stepFor()) }));
  const withMfa = guest();
  const challenged = await login(withMfa, leaderInfo.phone, '7251');
  assert.equal(dataOf(challenged).mfa_required, true);
  assert.equal(challenged.headers['set-cookie'], undefined);
  const verified = dataOf(await h.api(withMfa, 'post', '/auth/mfa/verify', {
    challenge: challenged.body.data.challenge, code: totp.hotp(secret, totp.stepFor() + 1),
  }));
  assert.equal(verified.profile.id, leaderInfo.id);
  assert.equal(dataOf(await h.api(withMfa, 'get', '/red/team')).id, team.id);

  const failures = await Promise.all(Array.from({ length: 5 }, (_, i) =>
    login(guest(), i % 2 ? memberInfo.phone : `0${memberInfo.phone.slice(4)}`, '9999', `198.51.100.${20 + i}`)));
  for (const attempt of failures) {
    assert.equal(attempt.status, 401);
    assert.equal(attempt.body.error, 'Incorrect phone number or PIN.');
  }
  assert.equal((await login(guest(), memberInfo.phone, '0372', '198.51.100.40')).status, 429);
  assert.equal((await save(member, '7201', { currentPin: '0372' })).status, 429);

  for (let i = 0; i < 20; i += 1) {
    const failure = await login(guest(), `+234900002${String(i).padStart(4, '0')}`, '0000', '203.0.113.18');
    assert.equal(failure.status, 401);
  }
  const blocked = await login(guest(), leaderInfo.phone, '7251', '203.0.113.18');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers['set-cookie'], undefined);
  assert.equal(dataOf(await login(guest(), leaderInfo.phone, '7251', '203.0.113.19')).mfa_required, true);
});

test('approved roster links bind leaders and members to their teams and support phone-less members', async () => {
  const teams = [
    { id: crypto.randomUUID(), name: `Roster Team A ${h.uniq()}`, leader: `Roster Leader A ${h.uniq()}`, phone: newPhone() },
    { id: crypto.randomUUID(), name: `Roster Team B ${h.uniq()}`, leader: `Roster Leader B ${h.uniq()}`, phone: newPhone() },
  ];
  for (const [index, item] of teams.entries()) {
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await query(`INSERT INTO red_roster_teams
      (id, source_key, name, review_status, created_at, updated_at) VALUES (?, ?, ?, 'ready', ?, ?)`,
    [item.id, `test:${h.uniq()}`, item.name, now, now]);
    item.leaderId = crypto.randomUUID();
    item.memberId = index === 0 ? crypto.randomUUID() : null;
    await query(`INSERT INTO red_roster_entries
      (id, source_key, roster_team_id, full_name, normalized_name, phone, phone_login, role, review_status, review_reasons, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'leader', 'ready', JSON_ARRAY(), ?, ?)`,
    [item.leaderId, `test:${h.uniq()}`, item.id, item.leader, item.leader.toLocaleLowerCase('en-NG'), item.phone,
      `+234${item.phone.slice(1)}`, now, now]);
    if (item.memberId) {
      item.member = `Phone-less Member ${h.uniq()}`;
      await query(`INSERT INTO red_roster_entries
        (id, source_key, roster_team_id, full_name, normalized_name, role, review_status, review_reasons, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'member', 'ready', JSON_ARRAY(), ?, ?)`,
      [item.memberId, `test:${h.uniq()}`, item.id, item.member, item.member.toLocaleLowerCase('en-NG'), now, now]);
    }
  }

  const leaderLink = dataOf(await h.api(admin, 'get', '/red/leader-link'));
  const leaderToken = tokenOf(leaderLink);
  assert.equal(leaderLink.path, `/red/roster/leader#${leaderToken}`);
  const leaderAgents = [];
  for (const [index, item] of teams.entries()) {
    const code = dataOf(await h.api(admin, 'post', `/red/roster/${item.leaderId}/activation-code`, {}), 201);
    const agent = guest();
    const activated = dataOf(await h.api(agent, 'post', '/public/red/roster/leader/activate', {
      token: leaderToken, name: item.leader, phone: `+234${item.phone.slice(1)}`,
      activation_code: code.code, pin: `31${index}7`, confirm_pin: `31${index}7`,
    }), 201);
    assert.equal(activated.profile.role, 'red_leader');
    assert.equal(activated.profile.name, item.leader);
    item.profileId = activated.profile.id;
    leaderAgents.push(agent);
  }

  const firstLeader = leaderAgents[0];
  const teamLink = dataOf(await h.api(firstLeader, 'get', '/red/team/roster-link'));
  const sameTeamLink = dataOf(await h.api(firstLeader, 'get', '/red/team/roster-link'));
  assert.equal(teamLink.path, sameTeamLink.path);
  assert.equal(teamLink.path, `/red/roster/member#${tokenOf(teamLink)}`);
  const code = dataOf(await h.api(firstLeader, 'post', `/red/team/roster/${teams[0].memberId}/activation-code`, {}), 201);
  const memberAgent = guest();
  const activatedMember = dataOf(await h.api(memberAgent, 'post', '/public/red/roster/member/activate', {
    token: tokenOf(teamLink), name: teams[0].member, phone: '', activation_code: code.code, pin: '8642', confirm_pin: '8642',
  }), 201);
  assert.equal(activatedMember.profile.role, 'red_member');
  assert.equal(activatedMember.profile.phone, null);
  assert.equal(dataOf(await h.api(memberAgent, 'get', '/red/dashboard')).current, 0);

  const repeatLogin = guest();
  const repeated = dataOf(await h.api(repeatLogin, 'post', '/public/red/roster/member/login', {
    token: tokenOf(teamLink), name: teams[0].member, phone: '', pin: '8642',
  }));
  assert.equal(repeated.profile.id, activatedMember.profile.id);
  assert.equal(dataOf(await h.api(repeatLogin, 'get', '/red/dashboard')).current, 0);

  const wrongTeam = await h.api(guest(), 'post', '/public/red/roster/member/login', {
    token: tokenOf(dataOf(await h.api(leaderAgents[1], 'get', '/red/team/roster-link'))),
    name: teams[0].member, phone: '', pin: '8642',
  });
  assert.equal(wrongTeam.status, 403);
  assert.equal(wrongTeam.body.error, 'You do not belong to this team.');

  const [beforeMfa] = await query('SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?', [teams[0].profileId]);
  const { secret } = dataOf(await h.api(firstLeader, 'post', '/auth/mfa/setup', {}));
  dataOf(await h.api(firstLeader, 'post', '/auth/mfa/enable', { code: totp.hotp(secret, totp.stepFor()) }));
  const challengeAgent = guest();
  const challenge = await h.api(challengeAgent, 'post', '/public/red/roster/leader/login', {
    token: leaderToken, name: teams[0].leader, phone: teams[0].phone, pin: '3107',
  });
  assert.equal(dataOf(challenge).mfa_required, true);
  assert.equal(challenge.headers['set-cookie'], undefined);
  const [afterMfa] = await query('SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?', [teams[0].profileId]);
  assert.equal(Number(afterMfa.count), Number(beforeMfa.count));
  const verified = dataOf(await h.api(challengeAgent, 'post', '/auth/mfa/verify', {
    challenge: challenge.body.data.challenge, code: totp.hotp(secret, totp.stepFor() + 1),
  }));
  assert.equal(verified.profile.id, teams[0].profileId);
});

test('R.E.D. roles fail closed across the private church API and retain self-service', async () => {
  for (const [agent, role] of [[leader, 'red_leader'], [member, 'red_member']]) {
    for (const [method, paths] of Object.entries(privateChurchRoutes)) {
      for (const path of paths) assert.equal((await h.api(agent, method, path)).status, 403, `${role}: ${method} ${path}`);
    }
    for (const path of ['/auth/me', '/auth/sessions', '/notifications', '/push/public-key']) {
      assert.equal((await h.api(agent, 'get', path)).status, 200, `${role}: GET ${path}`);
    }
    for (const path of ['/red/settings', adminRoutes, '/red/admin/teams']) {
      assert.equal((await h.api(agent, 'get', path)).status, 403, `${role}: GET ${path}`);
    }
  }
  const staff = dataOf(await h.api(admin, 'get', '/profiles'));
  assert.equal(staff.some(person => ['red_leader', 'red_member'].includes(person.role)), false);
});

test('deactivation revokes existing sessions and the audit chain remains valid', async () => {
  const deactivated = dataOf(await h.api(bishop, 'post', `/red/admin/teams/${team.id}/deactivate`));
  assert.ok(deactivated.deactivated_at);
  assert.equal((await h.api(leader, 'get', '/auth/me')).status, 401);
  assert.equal((await h.api(member, 'get', '/red/team')).status, 401);
  const [entry] = await query("SELECT role FROM activity_logs WHERE action = 'red.member_signup' AND user_id = ?", [memberInfo.id]);
  assert.equal(entry.role, 'red_member');
  const audit = dataOf(await h.api(bishop, 'get', '/audit/verify'));
  assert.equal(audit.ok, true, JSON.stringify(audit));
});
