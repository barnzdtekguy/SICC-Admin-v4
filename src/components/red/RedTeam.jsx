import { useEffect, useState } from 'react';
import { apiRequest } from '../../lib/api';
import { useAuth } from '../../hooks/useAuth';
import { ROLE_LABELS, ROLES } from '../../data/constants';
import { Alert, Btn, C, ConfirmDialog, Panel } from '../shared/UI';
import { InviteStatus, RedHero, RedLoading, RedProblem, ShareLink, formatRedTimestamp } from './RedShared';
import '../../styles/red.css';

export default function RedTeam({ activeTab, setActiveTab }) {
  const { profile } = useAuth();
  const leader = profile.role === ROLES.RED_LEADER;
  const linkPage = activeTab === 'red-join';
  const [team, setTeam] = useState(null);
  const [link, setLink] = useState(null);
  const [rosterEntries, setRosterEntries] = useState([]);
  const [activationCode, setActivationCode] = useState(null);
  const [error, setError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let mounted = true;
    const load = async () => {
      try {
        const nextTeam = await apiRequest('/red/team');
        let nextLink = null;
        let nextRoster = [];
        if (linkPage) {
          if (leader && nextTeam.roster_team_id) {
            [nextLink, nextRoster] = await Promise.all([
              apiRequest('/red/team/roster-link'),
              apiRequest('/red/team/roster'),
            ]);
          } else {
            nextLink = await apiRequest('/red/team/join-link');
          }
        }
        if (mounted) { setTeam(nextTeam); setLink(nextLink); setRosterEntries(nextRoster); }
      } catch (problem) { if (mounted) setError(problem); }
    };
    load();
    return () => { mounted = false; };
  }, [attempt, linkPage]);

  const regenerate = async () => {
    setConfirm(false);
    setActionError(null);
    setPending(true);
    try { setLink(await apiRequest('/red/team/join-link', { method: 'POST' })); }
    catch (problem) { setActionError(problem); }
    finally { setPending(false); }
  };

  const issueActivationCode = async entry => {
    setActionError(null);
    setActivationCode(null);
    setPending(true);
    try {
      const code = await apiRequest(`/red/team/roster/${encodeURIComponent(entry.id)}/activation-code`, { method: 'POST', body: {} });
      setActivationCode({ ...code, name: entry.full_name });
      setAttempt(previous => previous + 1);
    } catch (problem) { setActionError(problem); }
    finally { setPending(false); }
  };

  if (error) return <RedProblem error={error} retry={() => { setError(null); setAttempt(previous => previous + 1); }} />;
  if (!team) return <RedLoading />;
  const count = `${team.joined} of ${team.seat_limit} joined`;
  const full = team.joined >= team.seat_limit;
  return (
    <div className="red-page">
      <RedHero title={linkPage ? 'Team join link' : activeTab === 'red-team' ? 'My team' : 'Operation R.E.D.'}
        action={leader && !linkPage && <button type="button" className="role-home-primary" onClick={() => setActiveTab('red-join')}>Open join link</button>}>
        <p className="role-home-hero-note">Team led by {team.leader_name}</p>
        <div className="display role-home-hero-number">{team.joined}/{team.seat_limit}</div>
        <p>{count}</p>
      </RedHero>
      {linkPage ? (
        <Panel title={team.roster_team_id ? 'Share Link With Your Team Members' : 'Invite team members'}>
          <div className="red-stack">
            {team.roster_team_id && <p>Share this reusable link with your four team members. Members also need their private one-time activation code to set a PIN.</p>}
            {!team.roster_team_id && link && <InviteStatus invite={link} />}
            {team.roster_team_id && link?.path && <ShareLink key={link.id} path={link.path} message={`Join ${team.leader_name}’s team in Operation R.E.D.`} />}
            {!team.roster_team_id && !full && link?.path && <ShareLink key={link.id} path={link.path} message={`Join ${team.leader_name}’s team in Operation R.E.D.`} />}
            {!team.roster_team_id && full && <p>Your team is full.</p>}
            {!team.roster_team_id && !full && <div className="red-actions"><Btn variant="outline" loading={pending} onClick={() => link?.path ? setConfirm(true) : regenerate()}>{link ? 'Regenerate join link' : 'Generate join link'}</Btn></div>}
            {team.roster_team_id && rosterEntries.length > 0 && (
              <Panel title="Member activation codes">
                <ul className="red-list">
                  {rosterEntries.map(entry => (
                    <li key={entry.id}>
                      <div><strong>{entry.full_name}</strong><p>{entry.phone || 'No phone on roster'}</p></div>
                      {entry.linked_profile_id ? <small>Activated</small> : entry.review_status === 'ready'
                        ? <Btn size="sm" variant="outline" loading={pending} onClick={() => issueActivationCode(entry)}>Issue one-time code</Btn>
                        : <small>Roster record needs administrator review</small>}
                    </li>
                  ))}
                </ul>
              </Panel>
            )}
            {activationCode && <Alert type="success" message={`One-time activation code for ${activationCode.name}: ${activationCode.code}. Share privately; it expires in 24 hours.`} />}
            {actionError && <Alert type="error" message={actionError.message} />}
          </div>
        </Panel>
      ) : leader ? (
        <Panel title="Team roster">
          <ul className="red-list">
            {team.members?.map(member => (
              <li key={member.id}><div><strong>{member.name}</strong><p>{ROLE_LABELS[member.role]}</p></div><small>Joined {formatRedTimestamp(member.joined_at)}</small></li>
            ))}
          </ul>
        </Panel>
      ) : activeTab === 'overview' && (
        <Panel title="My team"><Btn variant="outline" onClick={() => setActiveTab('red-team')}>View team</Btn></Panel>
      )}
      {confirm && <ConfirmDialog title="Replace the join link?" message="The current link will stop working as soon as you create a replacement."
        confirmLabel="Replace link" onConfirm={regenerate} onCancel={() => setConfirm(false)} danger={false} />}
      {actionError?.status === 409 && <p style={{ color: C.textSecondary }}>Refresh to see your current team size.</p>}
    </div>
  );
}
