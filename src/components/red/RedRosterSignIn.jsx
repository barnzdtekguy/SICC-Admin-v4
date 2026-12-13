import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Alert, Btn, Input, Panel, Spinner } from '../shared/UI';
import { useAuth } from '../../hooks/useAuth';
import { apiRequest } from '../../lib/api';
import '../../styles/red.css';

const empty = { name: '', phone: '', activation_code: '', pin: '', confirm_pin: '' };

export default function RedRosterSignIn() {
  const { kind } = useParams();
  const leader = kind === 'leader';
  const validKind = leader || kind === 'member';
  const navigate = useNavigate();
  const { clearNotice, isAuthenticated, loading, loginWithRoster, profile } = useAuth();
  const [invite, setInvite] = useState(null);
  const [mode, setMode] = useState('activate');
  const [fields, setFields] = useState(empty);
  const [error, setError] = useState(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    document.title = `${leader ? 'Leader sign-in' : 'Join Your Team'} · Love Revolution App`;
    if (!validKind) return undefined;
    let mounted = true;
    apiRequest(`/public/red/roster/${kind}/inspect`, { method: 'POST', body: { token: window.location.hash.slice(1) } })
      .then(data => { if (mounted) setInvite(data); })
      .catch(problem => { if (mounted) setError(problem); });
    return () => { mounted = false; };
  }, [kind, leader, validKind]);

  useEffect(() => {
    if (loading || !isAuthenticated) return;
    navigate(profile?.role === 'red_leader' ? '/app/red-join' : '/app/overview', { replace: true });
  }, [isAuthenticated, loading, navigate, profile]);

  const update = key => value => setFields(previous => ({ ...previous, [key]: value }));
  const submit = async event => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const action = mode === 'activate' ? 'activate' : 'login';
      const result = await loginWithRoster(kind, action, { ...fields, token: window.location.hash.slice(1) });
      if (result.mfaRequired) {
        navigate('/login', { replace: true, state: { from: leader ? '/app/red-join' : '/app/overview' } });
        return;
      }
      if (!result.success) throw new Error(result.error);
      clearNotice();
      navigate(leader ? '/app/red-join' : '/app/overview', { replace: true });
    } catch (problem) {
      setError(problem);
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="red-public">
      <div className="red-public-card">
        <Panel>
          <div className="red-invite-brand">
            <img src="/salem-logo.png" alt="Salem International Christian Centre" width="55" height="55" />
            <strong>Love Revolution App</strong>
          </div>
          {loading && <div className="red-loading" role="status"><Spinner /> Checking your session…</div>}
          {!loading && !validKind && <p role="alert">This sign-in link is unavailable.</p>}
          {!loading && validKind && !invite && !error && <div className="red-loading" role="status"><Spinner /> Checking sign-in link…</div>}
          {!loading && error && <Alert type="error" message={error.message} />}
          {!loading && invite && (
            <div className="red-stack">
              <h1 className="display">{leader ? 'Leader sign-in' : 'Join Your Team'}</h1>
              {!leader && <p>{invite.team_name}</p>}
              <div className="red-actions" role="group" aria-label="Sign-in method">
                <Btn variant={mode === 'activate' ? 'solid' : 'outline'} onClick={() => { setMode('activate'); setError(null); }}>Activate account</Btn>
                <Btn variant={mode === 'login' ? 'solid' : 'outline'} onClick={() => { setMode('login'); setError(null); }}>I already set a PIN</Btn>
              </div>
              <form className="red-stack" onSubmit={submit}>
                <Input label="Full name" value={fields.name} onChange={update('name')} maxLength={160} required autoComplete="name" disabled={pending} />
                <Input label="Phone number (required if on the roster)" value={fields.phone} onChange={update('phone')}
                  type="tel" inputMode="tel" maxLength={40} autoComplete="tel" hint="Leave blank only if the approved roster has no phone number for you." disabled={pending} />
                {mode === 'activate' ? (
                  <>
                    <Input label="One-time activation code" value={fields.activation_code} onChange={update('activation_code')} maxLength={80} required disabled={pending} />
                    <Input label="Create a four-digit PIN" value={fields.pin} onChange={update('pin')} type="password" inputMode="numeric" maxLength={4} required disabled={pending} />
                    <Input label="Confirm PIN" value={fields.confirm_pin} onChange={update('confirm_pin')} type="password" inputMode="numeric" maxLength={4} required disabled={pending} />
                  </>
                ) : (
                  <Input label="Your four-digit PIN" value={fields.pin} onChange={update('pin')} type="password" inputMode="numeric" maxLength={4} required disabled={pending} />
                )}
                <Btn type="submit" loading={pending} full>{mode === 'activate' ? 'Activate and continue' : 'Sign in'}</Btn>
              </form>
            </div>
          )}
        </Panel>
      </div>
    </main>
  );
}
