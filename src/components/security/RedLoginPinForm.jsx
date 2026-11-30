import { useState } from 'react';
import { useAuth } from '../../hooks/useAuth';
import { apiRequest } from '../../lib/api';
import { Alert, Btn, Input, Modal } from '../shared/UI';
import { useToast } from '../shared/Toast';
import '../../styles/quick-login.css';

const digits = value => value.replace(/[^0-9]/g, '').slice(0, 4);

export default function RedLoginPinForm({ changing, onClose }) {
  const { applySession } = useAuth();
  const toast = useToast();
  const [currentPin, setCurrentPin] = useState('');
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event) {
    event.preventDefault();
    if (busy) return;
    if (pin !== confirmPin) { setError('Your PINs do not match.'); return; }
    setBusy(true);
    setError('');
    try {
      const body = { pin, confirmPin, ...(changing && { currentPin }) };
      const session = await apiRequest('/auth/red-pin', { method: 'POST', body });
      applySession(session);
      toast.success(changing ? 'Login PIN changed.' : 'Login PIN saved.');
      onClose();
    } catch (failure) {
      setError(failure.message);
      setCurrentPin('');
    } finally { setBusy(false); }
  }

  const ready = pin.length === 4 && confirmPin.length === 4 && (!changing || currentPin.length === 4);
  return (
    <Modal title={changing ? 'Change Login PIN' : 'Set Up a Login PIN'} onClose={() => { if (!busy) onClose(); }}>
      <form className="quick-login-fields" onSubmit={save}>
        {changing && <Input label="Current Login PIN" type="password" value={currentPin} onChange={value => setCurrentPin(digits(value))}
          autoComplete="current-password" inputMode="numeric" maxLength={4} required disabled={busy} autoFocus />}
        <Input label={changing ? 'New four-digit PIN' : 'Four-digit Login PIN'} type="password" value={pin} onChange={value => setPin(digits(value))}
          autoComplete="new-password" inputMode="numeric" maxLength={4} required disabled={busy} autoFocus={!changing} />
        <Input label="Confirm PIN" type="password" value={confirmPin} onChange={value => setConfirmPin(digits(value))}
          autoComplete="new-password" inputMode="numeric" maxLength={4} required disabled={busy} />
        {error && <Alert type="error" message={error} />}
        <div className="quick-login-actions">
          <Btn type="submit" loading={busy} disabled={!ready}>{changing ? 'Change PIN' : 'Save PIN'}</Btn>
          <Btn type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Btn>
        </div>
      </form>
    </Modal>
  );
}
