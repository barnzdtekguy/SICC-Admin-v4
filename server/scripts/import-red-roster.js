'use strict';
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { pool, queryOn } = require('../db');
const { auditTransaction } = require('../lib/audit');

function readRoster(path) {
  const python = process.env.SICC_IMPORT_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const result = spawnSync(python, [join(__dirname, 'read-red-roster.py'), path], {
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) throw new Error('Could not start Python. Set SICC_IMPORT_PYTHON to a Python 3 executable.');
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Could not parse the approved Project 3000 document.');
  return JSON.parse(result.stdout);
}

function summary(teams) {
  const entries = teams.flatMap(team => team.entries);
  const reasons = {};
  for (const entry of entries) {
    for (const reason of entry.review_reasons) reasons[reason] = (reasons[reason] || 0) + 1;
  }
  return {
    teams: teams.length,
    entries: entries.length,
    leaders: entries.filter(entry => entry.role === 'leader').length,
    members: entries.filter(entry => entry.role === 'member').length,
    missingPhone: entries.filter(entry => !entry.phone).length,
    reviewEntries: entries.filter(entry => entry.review_status === 'review').length,
    reviewReasons: reasons,
  };
}

function normalizedName(value) {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-NG');
}

async function applyRoster(teams) {
  return auditTransaction(null, async connection => {
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    for (const team of teams) {
      let [storedTeam] = await queryOn(connection, 'SELECT id FROM red_roster_teams WHERE source_key = ? FOR UPDATE', [team.source_key]);
      if (!storedTeam) {
        storedTeam = { id: randomUUID() };
        await queryOn(connection, `INSERT INTO red_roster_teams
          (id, source_key, name, review_status, review_reasons, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [storedTeam.id, team.source_key, team.name, 'ready', null, now, now]);
      } else {
        await queryOn(connection, 'UPDATE red_roster_teams SET name = ?, updated_at = ? WHERE id = ?', [team.name, now, storedTeam.id]);
      }

      for (const entry of team.entries) {
        const sourceKey = `${team.source_key}:${entry.serial}`;
        const [existing] = await queryOn(connection,
          'SELECT id, role, linked_profile_id FROM red_roster_entries WHERE source_key = ? FOR UPDATE', [sourceKey]);
        const reasons = [...entry.review_reasons];
        let role = entry.role;
        if (existing?.linked_profile_id && existing.role !== role) {
          role = existing.role;
          reasons.push('linked_account_role_changed');
        }
        const status = reasons.length ? 'review' : 'ready';
        const values = [
          entry.name || '', normalizedName(entry.name || ''), entry.prefix, entry.phone, entry.phone_login,
          role, status, JSON.stringify(reasons), now,
        ];
        if (!existing) {
          await queryOn(connection, `INSERT INTO red_roster_entries
            (id, source_key, roster_team_id, full_name, normalized_name, prefix, phone, phone_login, role,
              review_status, review_reasons, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [randomUUID(), sourceKey, storedTeam.id, entry.name || '', normalizedName(entry.name || ''), entry.prefix,
            entry.phone, entry.phone_login, role, status, JSON.stringify(reasons), now, now]);
        } else {
          await queryOn(connection, `UPDATE red_roster_entries SET full_name = ?, normalized_name = ?, prefix = ?,
            phone = ?, phone_login = ?, role = ?, review_status = ?, review_reasons = ?, updated_at = ?
            WHERE id = ?`,
          [...values, existing.id]);
        }
      }

      const [leader] = await queryOn(connection, `SELECT review_status, review_reasons FROM red_roster_entries
        WHERE roster_team_id = ? AND role = 'leader' ORDER BY source_key LIMIT 1`, [storedTeam.id]);
      await queryOn(connection, `UPDATE red_roster_teams SET review_status = ?, review_reasons = ?, updated_at = ?
        WHERE id = ?`,
      [leader?.review_status || 'review', leader?.review_reasons || JSON.stringify(['leader_missing']), now, storedTeam.id]);
    }

    const totals = summary(teams);
    return {
      data: { mode: 'applied', ...totals },
      event: { action: 'red.roster_imported', entity_type: 'red_roster', entity_id: null, after: totals },
    };
  });
}

async function main(args) {
  const [documentPath, flag, ...extra] = args;
  if (!documentPath || extra.length || (flag && flag !== '--apply')) {
    throw new Error('Usage: node server/scripts/import-red-roster.js <approved.docx> [--apply]');
  }
  const teams = readRoster(documentPath);
  const totals = summary(teams);
  const result = flag === '--apply'
    ? await applyRoster(teams)
    : { mode: 'dry-run', ...totals };
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`Project 3000 roster import failed: ${error.message}`);
    process.exitCode = 1;
  }).finally(() => pool.end());
}

module.exports = { readRoster, summary, normalizedName, applyRoster };
