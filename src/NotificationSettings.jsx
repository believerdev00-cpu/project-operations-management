// "How should the app tell me?" -- one sheet, opened from the bell or the
// account menu. The bell itself is always on and is not a choice here.
//
// This device first, with one large button, because that is what nearly
// everybody comes for. Then the email address and phone number, each proved
// with a code, and last what to be told about. A channel the organisation has
// not set up says so in plain words instead of offering a switch that does
// nothing.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { fill, useI18n } from './i18n.js';
import { formatDateTime } from './format.js';
import { trapFocus, useBusy, useScrollLock } from './ui.jsx';
import { DEVICE_DAYS, TOPICS } from '../shared/notificationRules.js';
import { deviceState, testThisDevice, turnOff, turnOn } from './push.js';

const json = (method, body) => ({ method, body: JSON.stringify(body) });

function Switch({ label, checked, disabled, onChange }) {
  return <label className="notify-switch">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
    <span>{label}</span>
  </label>;
}

// Resend's last word on an email, as the screens may say it. Anything it may
// add later reads as "accepted": taken, nothing more known.
const EMAIL_STATES = ['accepted', 'queued', 'scheduled', 'sent', 'delivered', 'opened', 'clicked', 'read', 'delivery_delayed', 'bounced',
  'complained', 'failed', 'suppressed', 'canceled', 'refused', 'unknown', 'status_unavailable'];
const emailStateLabel = (state, t) => t(`notify.emailState.${EMAIL_STATES.includes(state) ? state : 'accepted'}`);

function Contact({ channel, value, locked, busy, act, fetchJson, onSettings, t, language }) {
  const email = channel === 'email';
  const [address, setAddress] = useState(value.address);
  const [code, setCode] = useState('');
  const [asked, setAsked] = useState(false);
  useEffect(() => { setAddress(value.address); }, [value.address]);

  const save = (event) => {
    event.preventDefault();
    act(async () => {
      const result = await fetchJson(`/api/notifications/contact/${channel}`, json('PUT', { address }));
      onSettings(result.settings);
      setAsked(result.sent);
      // The server keeps a code it could not send; saying nothing here is what
      // left the Director waiting for an email that was never going to come.
      if (value.ready && !result.sent) throw new Error(t('notify.codeNotSent'));
      return result.sent ? t('notify.codeSent') : '';
    });
  };
  const confirm = (event) => {
    event.preventDefault();
    act(async () => {
      const result = await fetchJson(`/api/notifications/contact/${channel}/confirm`, json('POST', { code }));
      onSettings(result.settings);
      setAsked(false);
      setCode('');
      return t('notify.confirmedNow');
    });
  };
  const remove = () => act(async () => {
    const result = await fetchJson(`/api/notifications/contact/${channel}`, { method: 'DELETE' });
    onSettings(result.settings);
    setAsked(false);
  });

  return <section className="notify-part">
    <h3>{email ? t('notify.email') : t('notify.whatsapp')}</h3>
    <form className="notify-row" onSubmit={save}>
      <input type={email ? 'email' : 'tel'} inputMode={email ? 'email' : 'tel'} autoComplete={email ? 'email' : 'tel'} required
        aria-label={email ? t('notify.emailAddress') : t('notify.phoneNumber')} placeholder={email ? '' : '+250 …'}
        value={address} readOnly={locked} onChange={(event) => setAddress(event.target.value)} />
      <button className="secondary-btn" type="submit" disabled={busy || !address.trim() || (value.confirmed && address === value.address)}>
        {value.ready ? t('notify.sendCode') : t('notify.saveAddress')}</button>
    </form>
    {(asked || value.codePending) && <form className="notify-row" onSubmit={confirm}>
      <input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} required
        aria-label={t('notify.code')} placeholder="000000" value={code} onChange={(event) => setCode(event.target.value)} />
      <button className="primary-btn" type="submit" disabled={busy}>{t('notify.confirm')}</button>
    </form>}
    {value.address && <p className={value.confirmed ? 'notify-state good' : 'notify-state'}>
      {value.confirmed ? t('notify.confirmed') : t('notify.notConfirmed')}
      {!locked && <button className="text-btn" type="button" disabled={busy} onClick={remove}>{t('notify.remove')}</button>}
    </p>}
    {!value.confirmed && value.lastCode && <p className="notify-note">
      {fill(t('notify.lastCode'), { when: formatDateTime(value.lastCode.at, language), state: emailStateLabel(value.lastCode.state, t) })}</p>}
    {!value.confirmed && (asked || value.codePending) && <p className="notify-note">{email ? t('notify.codeHelp') : t('notify.codeHelpWhatsapp')}</p>}
    {!value.ready && <p className="notify-note">{email ? t('notify.emailNotReady') : t('notify.whatsappNotReady')}</p>}
    {value.ready && value.confirmed && !value.sends && <p className="notify-note">{t('notify.notSendingYet')}</p>}
    {value.sends && value.confirmed && <Switch checked={value.on} disabled={busy}
      label={email ? t('notify.emailOn') : t('notify.whatsappOn')}
      onChange={(on) => act(async () => { onSettings(await fetchJson('/api/notifications/settings', json('PUT', { channels: { [channel]: on } }))); })} />}
  </section>;
}

// The Director's list of what became of each email the system sent. Loaded on
// a press: it asks the mail service, which takes a moment.
function EmailLog({ fetchJson, act, busy, t, language }) {
  const [emails, setEmails] = useState(null);
  const load = () => act(async () => { setEmails((await fetchJson('/api/notifications/emails')).emails); });
  return <section className="notify-part">
    <h3>{t('notify.emailLog')}</h3>
    <p className="notify-note">{t('notify.emailLogNote')}</p>
    <button className="secondary-btn" type="button" disabled={busy} onClick={load}>{emails ? t('notify.emailLogRefresh') : t('notify.emailLogShow')}</button>
    {emails && !emails.length && <p className="notify-note">{t('notify.emailLogEmpty')}</p>}
    {emails && emails.length > 0 && <ul className="notify-log">
      {emails.map((email) => <li key={email.id}>
        <strong>{email.channel === 'whatsapp' ? t('notify.whatsapp') : t('notify.email')} · {t(`notify.emailPurpose.${email.purpose}`)}</strong>{email.person ? ` · ${email.person}` : ''}
        <span className="notify-note"> · {formatDateTime(email.at, language)}</span>
        <div className={['delivered', 'opened', 'clicked', 'read'].includes(email.state) ? 'notify-state good'
          : ['bounced', 'complained', 'failed', 'suppressed', 'refused'].includes(email.state) ? 'notify-state bad' : 'notify-state'}>
          {emailStateLabel(email.state, t)}{email.error ? ` (${email.error})` : ''}</div>
      </li>)}
    </ul>}
  </section>;
}

export default function NotificationSettings({ user, fetchJson, onClose }) {
  const { t, language } = useI18n();
  const panel = useRef(null);
  const [settings, setSettings] = useState(null);
  const [device, setDevice] = useState('');
  const [said, setSaid] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, run] = useBusy();
  const [turning, setTurning] = useState(false);
  useScrollLock(true);

  const act = useCallback((work) => run(async () => {
    setSaid('');
    setProblem('');
    try {
      setSaid(await work() || '');
    } catch (error) {
      // useApi's errors are already in the reader's language; the browser's own
      // (a DOMException, a TypeError) are English and mean nothing to them.
      const own = error instanceof DOMException || error instanceof TypeError;
      if (own) console.warn('Notification settings:', error);
      setProblem(own || !error.message ? t('app.requestFailed') : error.message);
      // It is written at the top, and the switch pressed may be far below it.
      panel.current?.scrollTo({ top: 0 });
    }
  }), [run, t]);

  useEffect(() => {
    let gone = false;
    Promise.all([fetchJson('/api/notifications/settings'), deviceState(user.id).catch(() => 'unsupported')])
      .then(([value, state]) => { if (!gone) { setSettings(value); setDevice(state); } })
      .catch((error) => { if (!gone) setProblem(error.message); });
    return () => { gone = true; };
  }, [fetchJson, user.id]);
  useEffect(() => { panel.current?.focus(); }, []);

  const enable = () => act(async () => {
    setTurning(true);
    const state = await turnOn(fetchJson, user.id, settings.push.key).finally(() => setTurning(false));
    if (state === 'slow') throw new Error(t('notify.slow'));
    if (state === 'failed') throw new Error(t('notify.failed'));
    setDevice(state);
    // The question was closed without an answer.
    if (state === 'off') throw new Error(t('notify.askedAgain'));
    // Turning a device on also undoes an earlier "no push at all".
    if (state === 'on' && !settings.push.on) await fetchJson('/api/notifications/settings', json('PUT', { channels: { push: true } }));
    setSettings(await fetchJson('/api/notifications/settings'));
    return state === 'on' ? t('notify.deviceOnNow') : '';
  });
  const disable = () => act(async () => {
    await turnOff(fetchJson);
    setDevice('off');
    setSettings(await fetchJson('/api/notifications/settings'));
  });
  const silenceAll = () => act(async () => {
    await turnOff(fetchJson);
    setDevice((state) => (state === 'on' ? 'off' : state));
    setSettings(await fetchJson('/api/notifications/devices', json('DELETE', { all: true })));
  });
  // "Turn off everywhere", pressed on another phone, counts here as well.
  const onHere = device === 'on' && Boolean(settings?.push.on);
  const others = settings ? settings.push.devices - (onHere ? 1 : 0) : 0;

  return createPortal(<div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="dialog-panel notify-panel" role="dialog" aria-modal="true" aria-labelledby="notify-title" tabIndex={-1} ref={panel}
      onKeyDown={(event) => trapFocus(event, panel.current, onClose)}>
      <h2 id="notify-title">{t('notify.title')}</h2>
      {problem && <p className="dialog-error" role="alert">{problem}</p>}
      {said && <p className="notify-state good" role="status">{said}</p>}
      {!settings && !problem && <p className="dialog-message">{t('app.loading')}</p>}
      {settings && <>
        <section className="notify-part">
          <h3>{t('notify.thisDevice')}</h3>
          {!settings.push.ready ? <p className="notify-note">{t('notify.pushNotReady')}</p>
            : device === 'home-screen' ? <p className="notify-note">{t('notify.homeScreen')}</p>
              : device === 'unsupported' ? <p className="notify-note">{t('notify.unsupported')}</p>
                : device === 'blocked' ? <p className="notify-note">{t('notify.blocked')}</p>
                  : onHere ? <>
                    <p className="notify-state good">{t('notify.deviceOn')}</p>
                    <p className="notify-note">{fill(t('notify.deviceDays'), { days: DEVICE_DAYS })}</p>
                    <div className="notify-row">
                      <button className="secondary-btn" type="button" disabled={busy} onClick={() => act(async () => { await testThisDevice(fetchJson); return t('notify.testSent'); })}>{t('notify.test')}</button>
                      <button className="text-btn" type="button" disabled={busy} onClick={disable}>{t('notify.turnOff')}</button>
                    </div>
                  </> : <>
                    <p className="notify-note">{t('notify.deviceOff')}</p>
                    <button className="primary-btn big-action" type="button" disabled={busy} aria-busy={turning} onClick={enable}>{turning ? t('notify.wait') : t('notify.turnOn')}</button>
                  </>}
          {others > 0 && <p className="notify-state">{t('notify.otherDevices')}
            <button className="text-btn" type="button" disabled={busy} onClick={silenceAll}>{t('notify.turnOffAll')}</button></p>}
        </section>
        {['email', 'whatsapp'].map((channel) => <Contact key={channel} channel={channel} value={settings[channel]}
          locked={channel === 'email' && settings.addressLocked} busy={busy} act={act} fetchJson={fetchJson} onSettings={setSettings} t={t} language={language} />)}
        {user.role === 'super-admin' && (settings.email.ready || settings.whatsapp.ready) && <EmailLog fetchJson={fetchJson} act={act} busy={busy} t={t} language={language} />}
        <section className="notify-part">
          <h3>{t('notify.topics')}</h3>
          {TOPICS.map((topic) => <Switch key={topic} label={t(`notify.topic.${topic}`)} checked={settings.topics[topic]} disabled={busy}
            onChange={(on) => act(async () => { setSettings(await fetchJson('/api/notifications/settings', json('PUT', { topics: { [topic]: on } }))); })} />)}
          <p className="notify-note">{t('notify.bellAlways')}</p>
        </section>
      </>}
      <div className="dialog-actions"><button className="secondary-btn" type="button" onClick={onClose}>{t('notify.close')}</button></div>
    </div>
  </div>, document.body);
}
