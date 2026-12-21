import { clearSession, readSession, refreshSession, writeSession } from './session.js';
import PlanTicker from './PlanTicker.jsx';
import { forgetOnExpiry, forgetOnSignOut, syncDevice } from './push.js';
import { serverText } from './serverText.js';
import { API_ERROR_CODES, MONEY_ERROR_CODES } from '../shared/apiErrors.js';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';

// The four whole-page modules, fetched the first time somebody opens them.
//
// Together they are the larger half of the interface, and no session needs
// more than a couple of them: a partner only ever sees PartnerPortal, a team
// member sees neither it nor ExternalPartners, and most managers never open
// the trips register. Importing them normally put all four in the one file
// every visitor downloads before the login form could be drawn -- slowest
// for exactly the field managers on a phone and a mobile connection.
//
// Each is a default export used at one place in this file, so there is no
// named import to break. What they share -- ExpensePanel, Fact, the money
// and date formatting -- now lives in its own module, which is what lets a
// bundler put them in separate files at all.
const MovementModule = lazy(() => import('./MovementModule.jsx'));
const NotificationSettings = lazy(() => import('./NotificationSettings.jsx'));
const PartnerPortal = lazy(() => import('./PartnerPortal.jsx'));
const ExternalPartners = lazy(() => import('./ExternalPartners.jsx'));
const MonthlyPlans = lazy(() => import('./MonthlyPlans.jsx'));
// The Boutique Management System (Project 5): its own workspace at #/boutique.
const Boutique = lazy(() => import('./Boutique.jsx'));
// Farming Management: its own workspace at #/farming.
const Farming = lazy(() => import('./Farming.jsx'));
import { DiscussionInbox } from './Discussion.jsx';
// The organisation is not a page: its two pieces sit where the work is (the
// teams on Projects and on Home, the chart on People and the GM's Home).
const TeamsSection = lazy(() => import('./Organization.jsx').then((module) => ({ default: module.TeamsSection })));
const OrganizationSection = lazy(() => import('./Organization.jsx').then((module) => ({ default: module.OrganizationSection })));
const GeneralManagerHome = lazy(() => import('./Organization.jsx').then((module) => ({ default: module.GeneralManagerHome })));
import { LANGUAGES, LanguageContext, displayLanguage, fill, setDisplayLanguage, useI18n, useLanguage, useT } from './i18n.js';
import { BUSINESS_OPERATIONS, isRetailOperation, operationName, operationsOf, runsTrips, worksIn, worksInBoutique, worksOnFarm } from '../shared/businessOperations.js';
import { OPERATIONS_WITH_CATEGORIES, OTHER_CATEGORY } from '../shared/categories.js';
import { DAY_COLUMNS } from '../shared/dailyReport.js';
import ActivityReview, {
  ACTIVITY_STATUSES, MIN_CORRECTION_NOTE, approvalTone, approverName, categoryLabel,
  deadlineNote, formatDate, statusTone
} from './ActivityReview.jsx';
import { DATE_STYLE, dateLocale, formatUsd, formatDateTime, dateText } from './format.js';
import { PasswordInput,
  ALL_OPERATIONS, DetailView, DialogProvider, ErrorBoundary, MINIMUM_PASSWORD_LENGTH, OperationChecks, PHONE_QUERY, buildHash, trapFocus, useBusy, useDialog,
  useHashRoute, useMediaQuery, useScrollLock
} from './ui.jsx';
import { activityJourney, formatLocal, journeyLabel, journeyTone } from './journey.jsx';
import Home, { noticeSentence } from './Home.jsx';
import { MonthTrend, ProjectProgress } from './Progress.jsx';

// The category presets offered per business operation. Keep in step with
// The operations with their categories, and the categories themselves, come from
// shared/categories.js -- one list, read by this file, by the API's seed data and
// by the monthly plan screens.
const sectors = OPERATIONS_WITH_CATEGORIES;

// ALL_OPERATIONS (from ui.jsx) is the working area a manager who covers every
// operation is filed under. It is not an operation id -- the API translates it
// into "no single area, covers all" on the account row -- so it must never be
// looked up in `sectors`.
const PROJECT_STATUSES = ['On Track', 'In Review', 'Delayed', 'Healthy'];

function categoriesForSector(sectorId) {
  return sectors.find((sector) => sector.id === sectorId)?.categories || [];
}

// Rows store the operation id ('movement'), which is not what a reader should
// see: they get "Facilitation", in their own language.
function sectorName(sectorId) {
  return operationName(sectorId, displayLanguage());
}

// Budget, spent and progress are no longer typed: they come from the project's
// activities (see PROJECT_FIGURES in server/index.js).
const emptyProject = { name: '', sector: 'agriculture', location: '', owner: '', status: 'On Track', category: '', managerId: '' };
// One form, two ways round. A manager raises an activity, which is born
// awaiting the Director's review, so it carries no status and no "approved"
// tick for the requester to set. The Director instead hands work out: the last
// three fields are theirs, and what they assign is funded from the start.
// Quantity starts at 1: most requests are for one thing, and it was one more
// box every manager had to fill before the form would send.
const emptyActivity = { projectId: '', sector: 'agriculture', categoryChoice: '', category: '', activity: '', description: '', materials: '', quantity: '1', costUsd: '', scheduledFor: '', signed: false, assignedTo: '', deadline: '', instructions: '' };
// The statuses that mean assigned work is still on the manager's desk. Closed
// and refused records drop out of their queue.
const OPEN_ASSIGNMENT_STATUSES = ['Pending Approval', 'Approved', 'Budget Adjusted', 'In Progress', 'Needs Correction'];
// `sectors` is what a manager runs (several are allowed); `sector` is a team
// member's one operation. accountPayload() sends whichever the role uses.
const emptyAccount = { username: '', name: '', password: '', role: 'manager', sector: '', sectors: [], managerId: '' };

function accountPayload(form) {
  const { sector, sectors: chosen, ...rest } = form;
  // A General Manager oversees every operation by role and carries none.
  if (form.role === 'general-manager') return { ...rest, managerId: form.managerId || null };
  return { ...rest, managerId: form.managerId || null, ...(form.role === 'manager' ? { sectors: chosen } : { sector }) };
}
const emptyRegister = { total: 0, roleCounts: {}, unassigned: 0, users: [] };
const emptyQueue = { activities: [], movements: [], total: 0 };
const emptyPartnerRegister = { total: 0, active: 0, byOperation: {}, partners: [] };
// Used only until the Director's reference rate has loaded, so an equivalent is
// never shown as zero while the page is still arriving.
const fallbackRate = { rwfPerUsd: 1450, cdfPerUsd: 2850 };

// Roles are stored as slugs; these are the words the Director reads.
function roleName(role, t) {
  return t(`role.${role}`);
}

function formatNumber(value) {
  return new Intl.NumberFormat(displayLanguage(), { maximumFractionDigits: 2 }).format(Number(value || 0));
}

function formatRwf(value) {
  return `RWF ${new Intl.NumberFormat(displayLanguage(), { maximumFractionDigits: 0 }).format(Number(value || 0))}`;
}

function formatShortDate(value) {
  return value ? dateText(new Date(value), dateLocale(displayLanguage()), DATE_STYLE) : '—';
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// Report pickers deal in calendar days, so the local date is assembled by hand.
// toISOString() would convert to UTC first and hand back yesterday for anyone
// east of Greenwich after midnight.
function todayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

// A custom period opens on the month so far, which is the range most often
// wanted, and is the one starting point that is never an empty report. Built
// when the section first needs it, not when the file loads -- a tab left open
// overnight would otherwise keep offering yesterday.
function defaultReportRange() {
  const today = todayIso();
  return { week: today, month: today.slice(0, 7), start: `${today.slice(0, 7)}-01`, end: today };
}

const REPORT_MODES = [['weekly', 'report.weekly'], ['monthly', 'report.monthly'], ['custom', 'report.custom']];

// The register is read a page at a time, filtered on the server, so an older
// activity is never silently missing because it fell outside the newest 100.
const REGISTER_PAGE = 50;
const emptyRegisterPage = { items: [], hasMore: false, loading: true, failed: false };

// ---- browser storage ---------------------------------------------------------

// Who is signed in is kept per tab (src/session.js): reloading a manager's tab
// used to open the Director's account when the Director had signed in last in
// another tab of the same browser. Blocked storage just means nobody is
// remembered.
const readStorage = readSession;
const writeStorage = writeSession;
const removeStorage = clearSession;

function readStoredUser() {
  try {
    const parsed = JSON.parse(readStorage('ops-user') || 'null');
    return parsed && typeof parsed === 'object' && parsed.id ? parsed : null;
  } catch {
    return null;
  }
}

// ---- talking to the API -------------------------------------------------------

// Why the API turned a session or a sign-in away, in the reader's language. The
// server's own sentence is the fallback for anything without a known code.
function authRefusal(payload, t) {
  switch (payload?.code) {
    case 'AUTH_REQUIRED':
    case 'TOKEN_INVALID':
    case 'ACCOUNT_GONE': return t('auth.sessionExpired');
    case 'PASSWORD_CHANGED': return t('auth.passwordChanged');
    case 'ACCOUNT_INACTIVE': return payload.status === 'suspended' ? t('auth.accountSuspended') : t('auth.accountRevoked');
    case 'BAD_CREDENTIALS': return t('auth.badCredentials');
    case 'TOO_MANY_ATTEMPTS': return t('auth.tooManyAttempts');
    case 'PASSWORD_CHANGE_REQUIRED': return t('auth.choosePasswordFirst');
    case 'CURRENT_PASSWORD_WRONG': return t('auth.currentPasswordWrong');
    case 'PASSWORD_SAME': return t('auth.passwordSame');
    default: return serverText(payload?.message, t) || t('auth.sessionExpired');
  }
}

// A refusal the API named with a code (shared/apiErrors.js), in the reader's
// language, with the values it carries filled in; money is shown as dollars.
function apiErrorText(payload, t) {
  const values = { ...payload };
  if (MONEY_ERROR_CODES.includes(payload.code) && payload.remaining !== undefined) values.remaining = formatUsd(payload.remaining);
  return fill(t(`apiError.${payload.code}`), values);
}

// The one way every screen reaches the API. It carries the session, turns a
// dead session into a sign-out, and reports failures in words a reader can act
// on -- the method, status and URL go to the console for whoever is debugging,
// not onto the screen.
// What the system has told this account, kept up to date while the page is being
// looked at: asked for again every 30 seconds, and at once when the reader
// comes back to the tab. It used to move only when they did something, so a
// Director with the app open all morning saw nothing arrive. A hidden tab asks
// for nothing.
//
// An answer is thrown away when a line was marked read after it was asked for,
// or while the mark was still on its way: it would show the line unread again.
const NOTICE_REFRESH_MS = 30000;
const NO_NOTICES = { items: [], unread: 0 };

function useNotices(fetchJson, limit, navigate, onError, user) {
  const [notices, setNotices] = useState(NO_NOTICES);
  const marks = useRef(0);
  const asked = useRef(0);
  const askedAt = useRef(0);
  const failed = useRef(onError);
  failed.current = onError;
  const savedLanguage = useRef(user.language);

  const refresh = useCallback(async () => {
    const request = ++asked.current;
    const marked = marks.current;
    askedAt.current = Date.now();
    const value = await fetchJson(`/api/notifications?limit=${limit}`);
    if (request === asked.current && marked === marks.current) setNotices(value);
  }, [fetchJson, limit]);

  useEffect(() => {
    const ask = () => { if (document.visibilityState === 'visible') refresh().catch(() => {}); };
    const timer = setInterval(ask, NOTICE_REFRESH_MS);
    const back = () => { if (Date.now() - askedAt.current > 5000) ask(); };
    document.addEventListener('visibilitychange', back);
    // From the service worker (public/sw.js): a notification has just reached
    // this device, or was pressed while the app was open behind it.
    const worker = navigator.serviceWorker;
    const fromWorker = ({ data }) => {
      if (data?.type === 'notice-arrived') refresh().catch(() => {});
      if (data?.type === 'notice-open' && /^#\//.test(data.hash || '')) { navigate(data.hash); refresh().catch(() => {}); }
    };
    worker?.addEventListener('message', fromWorker);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', back);
      worker?.removeEventListener('message', fromWorker);
    };
  }, [refresh, navigate]);

  // Once per sign-in: this browser's registration, and the language messages to
  // this person are written in -- the one they are reading the app in.
  const { language } = useI18n();
  useEffect(() => { syncDevice(fetchJson, user.id).catch((error) => console.warn('This device could not be registered:', error.message)); }, [fetchJson, user.id]);
  useEffect(() => {
    if (language === savedLanguage.current) return;
    savedLanguage.current = language;
    fetchJson('/api/notifications/settings', { method: 'PUT', body: JSON.stringify({ language }) }).catch(() => {});
  }, [fetchJson, language]);

  // Reflected on screen at once, so the count drops under the finger.
  const open = useCallback((notice) => {
    if (!notice.read) {
      marks.current += 1;
      setNotices((current) => ({
        items: current.items.map((item) => (item.id === notice.id ? { ...item, read: true } : item)),
        unread: Math.max(0, current.unread - 1)
      }));
      fetchJson(`/api/notifications/${notice.id}/read`, { method: 'PATCH' }).catch(() => {}).finally(() => { marks.current += 1; });
    }
    if (notice.link) navigate(notice.link);
  }, [fetchJson, navigate]);

  const markAll = useCallback(() => {
    marks.current += 1;
    setNotices((current) => ({ items: current.items.map((item) => ({ ...item, read: true })), unread: 0 }));
    fetchJson('/api/notifications/read-all', { method: 'POST' })
      .catch((markError) => failed.current(markError.message))
      .finally(() => { marks.current += 1; });
  }, [fetchJson]);

  return { notices, refreshNotices: refresh, openNotice: open, markAllNotices: markAll };
}

function useApi(token, onExpired) {
  const t = useT();
  const translator = useRef(t);
  translator.current = t;
  const expired = useRef(onExpired);
  expired.current = onExpired;
  const [online, setOnline] = useState(true);

  const request = useCallback(async (url, options = {}, { json = true } = {}) => {
    let response;
    try {
      response = await fetch(url, {
        ...options,
        headers: {
          ...(json ? { 'Content-Type': 'application/json' } : {}),
          Authorization: `Bearer ${token}`,
          ...(options.headers || {})
        }
      });
    } catch (networkError) {
      setOnline(false);
      console.warn(`${options.method || 'GET'} ${url} could not reach the server:`, networkError);
      throw new Error(translator.current('app.offline'));
    }
    setOnline(true);
    if (response.ok) return response;

    const payload = await response.json().catch(() => ({}));
    console.warn(`${options.method || 'GET'} ${url} -> ${response.status}`, payload);
    // A token that no longer works, or an account that may no longer sign in,
    // ends the session instead of leaving every screen failing with 401s.
    // A password the Director just reset is the same: signing in again leads
    // straight to choosing a new one.
    if (response.status === 401 || payload.code === 'ACCOUNT_INACTIVE' || payload.code === 'PASSWORD_CHANGE_REQUIRED') {
      const reason = authRefusal(payload, translator.current);
      expired.current(reason);
      throw new Error(reason);
    }
    // The code travels with the message, so a screen can act on a refusal
    // (choose who takes over) and not only print it.
    const failure = new Error(API_ERROR_CODES.includes(payload.code)
      ? apiErrorText(payload, translator.current)
      : payload.code ? authRefusal(payload, translator.current) : (serverText(payload.message, translator.current) || translator.current('app.requestFailed')));
    failure.code = payload.code || null;
    failure.payload = payload;
    throw failure;
  }, [token]);

  const fetchJson = useCallback(async (url, options = {}) => {
    const response = await request(url, options);
    return response.json().catch(() => ({}));
  }, [request]);

  // Multipart uploads set their own content type, boundary included.
  const upload = useCallback(async (url, formData) => {
    const response = await request(url, { method: 'POST', body: formData }, { json: false });
    return response.json().catch(() => []);
  }, [request]);

  const download = useCallback(async (url, filename) => {
    const response = await request(url, {}, { json: false });
    let blob;
    try {
      blob = await response.blob();
    } catch (bodyError) {
      // A report or spreadsheet arrives in two parts: the headers, which
      // `request` has already seen and judged healthy, and the file itself,
      // which is still streaming when we get here. A connection that dies in
      // between rejects *this* await, outside the guard in `request`, with the
      // browser's own untranslated TypeError -- and the forty callers that
      // show `error.message` as it stands put "Failed to fetch" on a
      // Director's screen in English. A dropped download is the same event as
      // any other dropped request, so it says the same sentence.
      setOnline(false);
      console.warn(`GET ${url} was cut off while the file was downloading:`, bodyError);
      throw new Error(translator.current('app.offline'));
    }
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Revoked after the browser has had a moment to start the download; some
    // mobile browsers cancel it when the object URL disappears immediately.
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }, [request]);

  // Opens an evidence file in a new tab. The address carries a file token that
  // lasts minutes and opens that one file, asked for at the moment of the click
  // -- never the session token, which in a link ends up in browser history.
  // The tab is opened before the request so the browser treats it as the
  // reader's own click rather than a popup.
  const openFile = useCallback(async (path) => {
    const tab = window.open('', '_blank');
    try {
      const { url } = await fetchJson('/api/auth/file-link', { method: 'POST', body: JSON.stringify({ path }) });
      if (tab) {
        tab.opener = null;
        tab.location.href = url;
      } else {
        window.location.assign(url);
      }
    } catch (fileError) {
      tab?.close();
      throw fileError;
    }
  }, [fetchJson]);

  return { fetchJson, upload, download, openFile, online };
}

// Changing your own password, from the account menu. The API hands back a fresh
// session -- every other session on the account has just ended -- which
// replaces the current one.
function useOwnPasswordChange(fetchJson, onSessionRenewed) {
  const t = useT();
  const dialog = useDialog();
  return useCallback(async () => {
    const answer = await dialog.password({
      title: t('account.changeMyPassword'),
      current: true,
      confirmLabel: t('auth.savePassword')
    });
    if (!answer) return;
    const result = await fetchJson('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword: answer.current, newPassword: answer.next })
    });
    onSessionRenewed(result.token, result.user, t('msg.ownPasswordChanged'));
  }, [dialog, fetchJson, onSessionRenewed, t]);
}

// ---- the application ------------------------------------------------------------

function App() {
  const { language, setLanguage, t } = useLanguage();
  // Set before anything renders, so the display helpers that are not components
  // -- sectorName here, areaLabel and deadlineNote elsewhere -- name things in
  // the language currently chosen.
  setDisplayLanguage(language);
  // Carried down the tree rather than passed to every component: the tables,
  // forms and detail panels that need it sit several levels below this one.
  const i18n = useMemo(() => ({ language, setLanguage, t }), [language, setLanguage, t]);

  const [token, setToken] = useState(() => readStorage('ops-token') || '');
  const [user, setUser] = useState(readStoredUser);
  // Why the reader is looking at the sign-in screen, when it was not their
  // choice: an expired session, a suspended account, a changed password.
  const [notice, setNotice] = useState('');
  // A one-off confirmation shown once the new workspace opens, for changes that
  // replace the session themselves -- choosing a new password.
  const [welcome, setWelcome] = useState('');

  const endSession = useCallback((reason = '') => {
    removeStorage('ops-token');
    removeStorage('ops-user');
    setToken('');
    setUser(null);
    setNotice(reason);
  }, []);

  // Signing out on purpose also forgets the page: whoever signs in next starts
  // on their own dashboard, not on the record the last person had open. An
  // expired session keeps it, so signing back in returns to the same place.
  // The device stops receiving notifications too: the next person to hold a
  // shared phone must not be told the last one's business.
  const signOut = useCallback(() => {
    window.history.replaceState(null, '', '#/');
    if (user) forgetOnSignOut(token, user.id).catch(() => {});
    endSession('');
  }, [endSession, token, user]);

  const startSession = useCallback((nextToken, nextUser, welcomeMessage = '') => {
    writeStorage('ops-token', nextToken);
    writeStorage('ops-user', JSON.stringify(nextUser));
    setNotice('');
    setWelcome(welcomeMessage);
    setToken(nextToken);
    setUser(nextUser);
  }, []);
  const clearWelcome = useCallback(() => setWelcome(''), []);

  // An invitation link (#/invite/<token>) opens its own screen, signed in or
  // not: it is somebody being let in for the first time.
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const follow = () => setHash(window.location.hash);
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const inviteToken = hash.startsWith('#/invite/') ? hash.slice('#/invite/'.length) : '';
  const leaveInvitation = useCallback(() => {
    window.history.replaceState(null, '', '#/');
    setHash('#/');
  }, []);

  // Nobody signed in on this screen, however that came about: this browser
  // stops being told the last person's business.
  const lastSignedIn = useRef(null);
  const signedInId = token ? user?.id ?? null : null;
  useEffect(() => {
    if (token) { lastSignedIn.current = signedInId; return; }
    forgetOnExpiry(lastSignedIn.current).catch((error) => console.warn('Notifications could not be ended here:', error));
  }, [token, signedInId]);

  // The stored account is a snapshot. It is confirmed against the API on every
  // start, and replaced with what the API says -- a manager moved to another
  // area gets the new area now, not at the next sign-in. Only a real refusal
  // signs the reader out: a network blip or a cold server start leaves them
  // signed in, where they will simply see the connection error.
  useEffect(() => {
    if (!token) return undefined;
    let cancelled = false;
    fetch('/api/auth/session', { headers: { Authorization: `Bearer ${token}` } })
      .then(async (response) => {
        if (cancelled) return;
        const payload = await response.json().catch(() => ({}));
        if (response.status === 401 || response.status === 403) {
          endSession(authRefusal(payload, t));
          return;
        }
        if (response.ok && payload.user) {
          refreshSession('ops-user', JSON.stringify(payload.user));
          setUser((current) => (JSON.stringify(current) === JSON.stringify(payload.user) ? current : payload.user));
        } else if (response.ok) {
          endSession(t('auth.sessionExpired'));
        }
      })
      .catch(() => {
        // Offline or the API is starting: keep the session.
        if (!cancelled && !readStoredUser()) setNotice(t('app.offline'));
      });
    return () => { cancelled = true; };
    // Checked once per token; a language change must not re-validate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, endSession]);

  let screen;
  if (inviteToken) {
    screen = <AcceptInvitationScreen inviteToken={inviteToken} onCancel={leaveInvitation}
      onSignedIn={(nextToken, nextUser) => { leaveInvitation(); startSession(nextToken, nextUser, t('invite.welcome')); }} />;
  } else if (!token || !user) {
    screen = <LoginScreen notice={notice} onSignedIn={startSession} />;
  } else if (user.mustChangePassword) {
    // The API refuses everything else until this is done, so nothing else is
    // drawn -- a workspace here would only fill with refusals.
    screen = <ChoosePasswordScreen token={token} user={user} onChosen={startSession} onSignOut={signOut} onExpired={endSession} />;
  } else if (user.role === 'partner') {
    screen = <PartnerWorkspace key={`${user.id}:${token}`} token={token} user={user} onLogout={signOut} onExpired={endSession} onSessionRenewed={startSession} welcome={welcome} onWelcomeShown={clearWelcome} />;
  } else {
    screen = <InternalWorkspace key={`${user.id}:${token}`} token={token} user={user} onLogout={signOut} onExpired={endSession} onSessionRenewed={startSession} welcome={welcome} onWelcomeShown={clearWelcome} />;
  }

  return <LanguageContext.Provider value={i18n}>
    <DialogProvider>{screen}</DialogProvider>
  </LanguageContext.Provider>;
}

// The sign-in form keeps its own state, so it is thrown away the moment someone
// signs in. It used to live on App, and signing out left the previous person's
// username and password filled in for whoever sat down next.
function LoginScreen({ notice, onSignedIn }) {
  const { language, setLanguage, t } = useI18n();
  const [form, setForm] = useState({ username: '', password: '' });
  const [error, setError] = useState('');
  const [busy, run] = useBusy();

  const submit = (event) => {
    event.preventDefault();
    run(async () => {
      setError('');
      try {
        const response = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(form)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.code ? authRefusal(payload, t) : (payload.message || t('app.requestFailed')));
        onSignedIn(payload.token, payload.user);
      } catch (loginError) {
        setError(loginError.message === 'Failed to fetch' || loginError.name === 'TypeError' ? t('app.offline') : loginError.message);
      }
    });
  };

  return <div className="login-shell"><form className="login-card" onSubmit={submit}>
    <div className="login-brand"><img className="login-logo" src="/logo-mark.png" alt="" /><strong>{t('app.name')}</strong></div>
    <LanguagePicker buttons language={language} setLanguage={setLanguage} label={t('app.language')} />
    <h1>{t('auth.signIn')}</h1>
    <p>{t('auth.signInBlurb')}</p>
    {notice && <div className="notice-banner" role="status">{notice}</div>}
    <label>{t('auth.username')}<input required autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck="false" value={form.username} onChange={(event) => setForm({ ...form, username: event.target.value })} /></label>
    <label>{t('auth.password')}<PasswordInput required autoComplete="current-password" value={form.password} onChange={(event) => setForm({ ...form, password: event.target.value })} /></label>
    <button className="primary-btn full-width" type="submit" disabled={busy}>{busy ? t('auth.signingIn') : t('auth.signIn')}</button>
    {error && <div className="error-state" role="alert">{error}</div>}
    {/* Only the Director resets a password, so this says who to ask rather
        than offering a link that could do nothing. */}
    <p className="field-hint">{t('auth.forgotHelp')}</p>
  </form></div>;
}

// The page an invitation email links to: who it is for, their username, and
// two boxes for the password they choose. Saving it signs them straight in.
function AcceptInvitationScreen({ inviteToken, onSignedIn, onCancel }) {
  const { language, setLanguage, t } = useI18n();
  const [invite, setInvite] = useState(null);
  const [gone, setGone] = useState('');
  const [form, setForm] = useState({ next: '', repeat: '' });
  const [error, setError] = useState('');
  const [busy, run] = useBusy();

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/auth/invitation/${encodeURIComponent(inviteToken)}`)
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (cancelled) return;
        if (response.ok) setInvite(payload);
        else setGone(response.status === 410 ? t('invite.gone') : (payload.message || t('app.requestFailed')));
      })
      .catch(() => { if (!cancelled) setGone(t('app.offline')); });
    return () => { cancelled = true; };
    // Read once per link; a language change must not ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inviteToken]);

  const submit = (event) => {
    event.preventDefault();
    if (form.next.trim().length < MINIMUM_PASSWORD_LENGTH) { setError(t('dialog.passwordTooShort')); return; }
    if (form.next !== form.repeat) { setError(t('dialog.passwordMismatch')); return; }
    run(async () => {
      setError('');
      try {
        const response = await fetch(`/api/auth/invitation/${encodeURIComponent(inviteToken)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: form.next })
        });
        const payload = await response.json().catch(() => ({}));
        if (response.status === 410) { setGone(t('invite.gone')); return; }
        if (!response.ok) throw new Error(payload.message || t('app.requestFailed'));
        onSignedIn(payload.token, payload.user);
      } catch (acceptError) {
        setError(acceptError.name === 'TypeError' ? t('app.offline') : acceptError.message);
      }
    });
  };

  return <div className="login-shell"><form className="login-card" onSubmit={submit}>
    <div className="login-brand"><img className="login-logo" src="/logo-mark.png" alt="" /><strong>{t('app.name')}</strong></div>
    <LanguagePicker buttons language={language} setLanguage={setLanguage} label={t('app.language')} />
    {gone ? <>
      <h1>{t('invite.goneTitle')}</h1>
      <div className="error-state" role="alert">{gone}</div>
      <button className="primary-btn full-width" type="button" onClick={onCancel}>{t('auth.signIn')}</button>
    </> : !invite ? <div className="loading-state"><span className="spinner" />{t('app.loading')}</div> : <>
      <h1>{fill(t('invite.title'), { name: invite.name })}</h1>
      <p>{fill(t('invite.blurb'), { username: invite.username })}</p>
      <label>{t('dialog.newPassword')}<PasswordInput required autoComplete="new-password" minLength={MINIMUM_PASSWORD_LENGTH} value={form.next} onChange={(event) => setForm({ ...form, next: event.target.value })} /></label>
      <label>{t('dialog.repeatPassword')}<PasswordInput required autoComplete="new-password" value={form.repeat} onChange={(event) => setForm({ ...form, repeat: event.target.value })} /></label>
      <p className="field-hint">{t('dialog.passwordTooShort')}</p>
      <button className="primary-btn full-width" type="submit" disabled={busy}>{busy ? t('report.working') : t('invite.start')}</button>
      {error && <div className="error-state" role="alert">{error}</div>}
    </>}
  </form></div>;
}

// Shown in place of the workspace while the account still has a password somebody
// else chose: the Director's starting password, or one the Director set. It asks
// for that password again, so a session left open on someone's desk cannot be
// used to lock its owner out.
function ChoosePasswordScreen({ token, user, onChosen, onSignOut, onExpired }) {
  const { language, setLanguage, t } = useI18n();
  const [form, setForm] = useState({ current: '', next: '', repeat: '' });
  const [error, setError] = useState('');
  const [busy, run] = useBusy();

  const submit = (event) => {
    event.preventDefault();
    if (form.next.trim().length < MINIMUM_PASSWORD_LENGTH) { setError(t('dialog.passwordTooShort')); return; }
    if (form.next !== form.repeat) { setError(t('dialog.passwordMismatch')); return; }
    run(async () => {
      setError('');
      try {
        const response = await fetch('/api/auth/password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ currentPassword: form.current, newPassword: form.next })
        });
        const payload = await response.json().catch(() => ({}));
        if (response.status === 401 || payload.code === 'ACCOUNT_INACTIVE') { onExpired(authRefusal(payload, t)); return; }
        if (!response.ok) throw new Error(payload.code ? authRefusal(payload, t) : (payload.message || t('app.requestFailed')));
        onChosen(payload.token, payload.user, t('msg.ownPasswordChanged'));
      } catch (changeError) {
        setError(changeError.name === 'TypeError' ? t('app.offline') : changeError.message);
      }
    });
  };

  return <div className="login-shell"><form className="login-card" onSubmit={submit}>
    <div className="login-brand"><img className="login-logo" src="/logo-mark.png" alt="" /><strong>{t('app.name')}</strong></div>
    <LanguagePicker buttons language={language} setLanguage={setLanguage} label={t('app.language')} />
    <h1>{t('auth.choosePasswordTitle')}</h1>
    <p>{fill(t('auth.choosePasswordBlurb'), { name: user.name })}</p>
    <label>{t('auth.currentPassword')}<PasswordInput required autoComplete="current-password" value={form.current} onChange={(event) => setForm({ ...form, current: event.target.value })} /></label>
    <label>{t('dialog.newPassword')}<PasswordInput required autoComplete="new-password" minLength={MINIMUM_PASSWORD_LENGTH} value={form.next} onChange={(event) => setForm({ ...form, next: event.target.value })} /></label>
    <label>{t('dialog.repeatPassword')}<PasswordInput required autoComplete="new-password" value={form.repeat} onChange={(event) => setForm({ ...form, repeat: event.target.value })} /></label>
    <p className="field-hint">{t('dialog.passwordTooShort')}</p>
    <button className="primary-btn full-width" type="submit" disabled={busy}>{busy ? t('report.working') : t('auth.savePassword')}</button>
    {error && <div className="error-state" role="alert">{error}</div>}
    <button className="text-btn full-width" type="button" onClick={onSignOut}>{t('app.signOut')}</button>
  </form></div>;
}

// ---- the shell: sidebar on a wide screen, drawer on a phone ---------------------

// One small line icon per page, so the pages can be told apart at a glance in
// the sidebar and the drawer. Drawn inline: no icon font or extra request.
const NAV_ICON_PATHS = {
  dashboard: 'M4 13h7V4H4v9Zm0 7h7v-5H4v5Zm9 0h7v-9h-7v9Zm0-16v5h7V4h-7Z',
  projects: 'M3 7h6l2 2h10v10H3V7Z',
  activities: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
  monthly: 'M7 3v3M17 3v3M4 8h16M5 5h14v15H5V5Zm4 7h2m2 0h2m-6 4h2',
  approvals: 'M5 12l4 4L19 6',
  movements: 'M3 16V7h11v9M14 10h4l3 3v3h-7M7 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm10 0a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  reports: 'M5 20V10m7 10V4m7 16v-7',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  users: 'M16 19v-1a4 4 0 0 0-8 0v1M12 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7 8v-1a3 3 0 0 0-2-2.8M17 5.2a3 3 0 0 1 0 5.6',
  partners: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm-9 9h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9Z',
  // A shopping bag: the boutique.
  boutique: 'M6 8h12l1 12H5L6 8Zm3 0V6a3 3 0 0 1 6 0v2',
  // A barn: the farm.
  farming: 'M3 10l9-6 9 6v10H3V10Zm6 10v-6h6v6M9 14l6 6M15 14l-6 6'
};

function NavIcon({ id }) {
  const path = NAV_ICON_PATHS[id];
  return <span className="nav-icon" aria-hidden="true">
    {path && <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>}
  </span>;
}

// The bell: what the system has told this person, and how many of those they
// have not opened yet. One list for every role -- a manager's "your plan was
// assigned" and the Director's "a report is waiting" are the same mechanism
// seen from either end. Each line is one sentence built from the event's kind
// and params in the reader's language (the server stores no sentence), and
// opening a line marks it read and goes where the event happened.
//
// A partner gets the bell too, for the one event written to them: a project
// the Director shared with them. /api/notifications only ever returns the
// reader's own rows.
function NotificationBell({ notices, onOpen, onMarkAll, onSettings, compact = false }) {
  const { language, t } = useI18n();
  const [open, setOpen] = useState(false);
  const panel = useRef(null);
  const items = notices?.items || [];
  const unread = notices?.unread || 0;

  // Closes on a click anywhere else, or on Escape: a dropdown that only closes
  // through its own button is a dropdown somebody leaves open by accident.
  useEffect(() => {
    if (!open) return undefined;
    const away = (event) => { if (panel.current && !panel.current.contains(event.target)) setOpen(false); };
    const escape = (event) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', escape); };
  }, [open]);

  if (!notices) return null;
  return <div className={compact ? 'notice-bell notice-bell-compact' : 'notice-bell'} ref={panel}>
    <button type="button" className="icon-btn notice-btn" aria-expanded={open} aria-haspopup="true"
      aria-label={unread ? `${t('notice.title')}: ${fill(t('notice.unread'), { count: unread })}` : t('notice.title')}
      onClick={() => setOpen((current) => !current)}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0" />
      </svg>
      {unread > 0 && <span className="notice-count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
    </button>
    {open && <div className="notice-panel" role="dialog" aria-label={t('notice.title')}>
      <div className="notice-head">
        <strong>{t('notice.title')}</strong>
        {unread > 0 && <button type="button" className="text-btn" onClick={onMarkAll}>{t('notice.markAll')}</button>}
        <button type="button" className="icon-btn notice-close" aria-label={t('notice.close')} onClick={() => setOpen(false)}>&times;</button>
      </div>
      {items.length ? <ul className="notice-list">
        {items.map((notice) => <li key={notice.id}>
          <button type="button" className={notice.read ? 'notice-item' : 'notice-item unread'}
            onClick={() => { setOpen(false); onOpen(notice); }}>
            <span className="notice-text">{noticeSentence(notice, t, language)}</span>
            <small>{dateText(new Date(notice.createdAt), language, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</small>
          </button>
        </li>)}
      </ul> : <p className="notice-empty">{t('notice.none')}</p>}
      {onSettings && <button type="button" className="text-btn notice-foot" onClick={() => { setOpen(false); onSettings(); }}>{t('notify.open')}</button>}
    </div>}
  </div>;
}

function AppShell({
  user, subtitle, brandLinks = null, navLabel, nav = [], bottomNav = null, activeId, onNavigate, sidebarContent, eyebrow, title,
  badge = 0, onBadge, online, refreshing, onRefresh, onLogout, onChangePassword, accountLines = [], children,
  notices = null, onOpenNotice, onMarkAllNotices, fetchJson, ticker = null
}) {
  const { language, setLanguage, t } = useI18n();
  const phone = useMediaQuery(PHONE_QUERY);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const openSettings = useCallback(() => { setDrawerOpen(false); setNotifyOpen(true); }, []);
  const sidebar = useRef(null);
  const menuButton = useRef(null);
  const drawerActive = phone && drawerOpen;
  // "More" is only drawn when a page is missing from the bottom bar, so it
  // cannot be the only way into the menu: the menu also holds the language, the
  // password and Sign out. A manager and a team member have their every page in
  // the bar, and for them the burger was hidden as well -- on a phone, often a
  // shared one, they could not sign out at all. One of the two is always there.
  const moreInBar = Boolean(bottomNav) && nav.some(([id]) => !bottomNav.includes(id));
  useScrollLock(drawerActive);

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    menuButton.current?.focus();
  }, []);

  useEffect(() => {
    if (drawerActive) sidebar.current?.querySelector('.drawer-close')?.focus();
  }, [drawerActive]);

  // Leaving a phone-sized window with the drawer open must not leave it open
  // behind the desktop layout.
  useEffect(() => { if (!phone) setDrawerOpen(false); }, [phone]);
  // Every page change closes it: the reader chose where to go.
  useEffect(() => { setDrawerOpen(false); }, [activeId]);

  const go = (id) => {
    setDrawerOpen(false);
    onNavigate(id);
  };

  return <div className={`application-shell${drawerActive ? ' drawer-open' : ''}`}>
    <header className={moreInBar ? 'mobile-bar has-bottom-nav' : 'mobile-bar'}>
      {/* Where the bottom bar has "More", that opens the menu instead. */}
      {!moreInBar && <button
        ref={menuButton}
        className="icon-btn menu-btn"
        type="button"
        aria-label={t('app.menu')}
        aria-expanded={drawerActive}
        aria-controls="app-sidebar"
        onClick={() => setDrawerOpen(true)}
      ><span className="burger" aria-hidden="true"><span /><span /><span /></span></button>}
      <span className="mobile-title">{title}</span>
      {!bottomNav && badge > 0 && <button className="mobile-badge" type="button" onClick={onBadge}
        aria-label={fill(t('app.waitingOnYou'), { count: badge })}>{badge}</button>}
      {notices && <NotificationBell notices={notices} onOpen={onOpenNotice} onMarkAll={onMarkAllNotices} onSettings={openSettings} compact />}
      {onRefresh && <button className="icon-btn" type="button" onClick={onRefresh} disabled={refreshing} aria-label={t('action.refresh')}>
        <span className={refreshing ? 'refresh-glyph spinning' : 'refresh-glyph'} aria-hidden="true">&#8635;</span>
      </button>}
    </header>
    <div className="drawer-backdrop" aria-hidden="true" onClick={closeDrawer} />
    {notifyOpen && <Suspense fallback={null}><NotificationSettings user={user} fetchJson={fetchJson} onClose={() => setNotifyOpen(false)} /></Suspense>}

    <aside
      id="app-sidebar"
      ref={sidebar}
      className="sidebar"
      aria-label={navLabel}
      aria-hidden={phone && !drawerOpen ? 'true' : undefined}
      onKeyDown={drawerActive ? (event) => trapFocus(event, sidebar.current, closeDrawer) : undefined}
    >
      <div className="sidebar-top">
        <div className="brand-block">
          <div className="brand-lockup"><img className="brand-logo" src="/logo-mark.png" alt="" /><strong>{t('app.name')}</strong></div>
          {/* The operations under the logo are a way in, not a caption: each is
              a chip, in its operation's colour, that opens that operation's work. */}
          {brandLinks
            ? <div className="brand-links" role="group" aria-label={t('app.businessOperation')}>
              {brandLinks.map((link) => <button key={link.id} type="button" className={`brand-link brand-link-${link.id}`} onClick={link.onClick}>
                <span className="brand-dot" aria-hidden="true" />{link.label}
              </button>)}
            </div>
            : <span className="brand-sub">{subtitle}</span>}
        </div>
        <button className="icon-btn drawer-close" type="button" onClick={closeDrawer} aria-label={t('app.closeMenu')}>&times;</button>
      </div>
      {nav.length > 0 && <nav aria-label={navLabel}>
        {[['main', t('app.workspace')], ['review', t('nav.groupReview')], ['manage', t('nav.groupManage')], ['more', t('nav.more')]].map(([group, groupLabel]) => {
          const items = nav.filter((item) => (item[3] || 'main') === group);
          if (!items.length) return null;
          return <div key={group} className="nav-group">
            <div className="sidebar-label">{groupLabel}</div>
            {items.map(([id, label, count]) => <button
              key={id}
              className={activeId === id ? 'nav-item active' : 'nav-item'}
              aria-current={activeId === id ? 'page' : undefined}
              onClick={() => go(id)}
              type="button"
            >
              <NavIcon id={id} />
              <span className="nav-label">{label}</span>
              {count > 0 && <span className="nav-badge"><span className="sr-only">{fill(t('app.waitingOnYou'), { count })}</span><span aria-hidden="true">{count}</span></span>}
            </button>)}
          </div>;
        })}
      </nav>}
      {sidebarContent}
      <div className="sidebar-bottom">
        <LanguagePicker language={language} setLanguage={setLanguage} label={t('app.language')} />
        <div className="sidebar-label">{t('app.signedInAs')}</div>
        <strong>{user.name}</strong>
        {accountLines.map((line) => <span key={line}>{line}</span>)}
        {notices && <button className="account-btn" onClick={openSettings} type="button">{t('notify.open')}</button>}
        {onChangePassword && <button className="account-btn" onClick={() => { setDrawerOpen(false); onChangePassword(); }} type="button">{t('account.changeMyPassword')}</button>}
        <button className="logout-btn" onClick={onLogout} type="button">{t('app.signOut')}</button>
      </div>
    </aside>

    <div className="main-area">
      <header className="top-header">
        <div><span className="eyebrow">{eyebrow}</span><h1 id="page-title" tabIndex={-1}>{title}</h1></div>
        <div className="header-meta">
          {/* While connected the green dot says it on its own; the word stays for
              screen readers and as the dot's tooltip. "Updating…" and "Offline"
              are still written out, because those are worth noticing. */}
          <span className={online ? 'connection-dot' : 'connection-dot offline'} aria-hidden="true" title={online ? t('app.online') : t('app.offlineShort')} />
          <span role="status" className={online && !refreshing ? 'sr-only' : undefined}>{online ? (refreshing ? t('app.refreshing') : t('app.online')) : t('app.offlineShort')}</span>
          {onRefresh && <button className="text-btn" type="button" onClick={onRefresh} disabled={refreshing}>{t('action.refresh')}</button>}
          {notices && <NotificationBell notices={notices} onOpen={onOpenNotice} onMarkAll={onMarkAllNotices} onSettings={openSettings} />}
        </div>
      </header>
      {/* The strip along the top of every page -- a manager's month, sliding
          (PlanTicker). Under the header on a computer, under the phone's bar. */}
      {ticker}
      <main id="main-content" className={bottomNav ? 'main-content with-bottom-nav' : 'main-content'}>{children}</main>
    </div>

    {/* On a phone: the everyday pages under the thumb, and More for the rest,
        the account and the language. Hidden on wider screens by the stylesheet. */}
    {bottomNav && <nav className="bottom-nav" aria-label={t('app.quickNavigation')}>
      {bottomNav.map((id) => {
        const item = nav.find(([navId]) => navId === id);
        if (!item) return null;
        const [, fullLabel, count, , shortLabel] = item;
        const label = shortLabel || fullLabel;
        return <button key={id} type="button" className={activeId === id ? 'bottom-nav-item active' : 'bottom-nav-item'}
          aria-current={activeId === id ? 'page' : undefined} onClick={() => go(id)}>
          <span className="bottom-nav-icon"><NavIcon id={id} />{count > 0 && <span className="bottom-nav-badge" aria-hidden="true">{count}</span>}</span>
          <span className="bottom-nav-label">{label}{count > 0 && <span className="sr-only"> {fill(t('app.waitingOnYou'), { count })}</span>}</span>
        </button>;
      })}
      {/* "More" is only worth a slot when something is actually behind it. A team
          member's pages are all in the bar, so they reach the menu (language,
          password, sign out) from the burger at the top instead. */}
      {moreInBar && <button ref={menuButton} type="button"
        className={drawerActive || !bottomNav.includes(activeId) ? 'bottom-nav-item active' : 'bottom-nav-item'}
        aria-expanded={drawerActive} aria-controls="app-sidebar" onClick={() => setDrawerOpen(true)}>
        <span className="bottom-nav-icon"><NavIcon id="more" /></span>
        <span className="bottom-nav-label">{t('nav.more')}</span>
      </button>}
    </nav>}
  </div>;
}

// Success fades on its own; an error stays until it is read and dismissed, or
// the reader moves on.
function Banners({ message, error, onDismissMessage, onDismissError }) {
  const t = useT();
  useEffect(() => {
    if (!message) return undefined;
    const timer = setTimeout(onDismissMessage, 6000);
    return () => clearTimeout(timer);
  }, [message, onDismissMessage]);

  return <div className="banner-stack">
    {message && <div className="success-banner" role="status"><span>{message}</span><button type="button" onClick={onDismissMessage}>{t('app.dismiss')}</button></div>}
    {error && <div className="error-banner" role="alert"><span>{error}</span><button type="button" onClick={onDismissError}>{t('app.dismiss')}</button></div>}
  </div>;
}

// ---- the external partner's application ---------------------------------------

const PARTNER_TABS = ['overview', 'projects', 'activities', 'movements', 'reports', 'updates', 'messages'];

function PartnerWorkspace({ token, user, onLogout, onExpired, onSessionRenewed, welcome, onWelcomeShown }) {
  const { language, t } = useI18n();
  const [route, navigate] = useHashRoute();
  const { fetchJson, download, online } = useApi(token, onExpired);
  const [error, setError] = useState('');
  const [message, setMessage] = useState(welcome || '');
  useEffect(() => { if (welcome) onWelcomeShown(); }, [welcome, onWelcomeShown]);
  const changeOwnPassword = useOwnPasswordChange(fetchJson, onSessionRenewed);
  const [reloadKey, setReloadKey] = useState(0);
  const tab = PARTNER_TABS.includes(route.view) ? route.view : 'overview';
  // What the Director has told this partner (a project shared with them).
  const { notices, refreshNotices, openNotice, markAllNotices } = useNotices(fetchJson, 20, navigate, setError, user);
  useEffect(() => { refreshNotices().catch(() => {}); }, [refreshNotices, reloadKey]);

  useEffect(() => {
    if (route.view !== tab) navigate(buildHash(tab), { replace: true });
  }, [route.view, tab, navigate]);

  const clearError = useCallback(() => setError(''), []);

  // An external business partner gets a different application, not a trimmed
  // version of the internal one: a read-only window onto the single business
  // operation their account carries. The internal registers, approvals and
  // administration are never constructed for them, and the API would refuse
  // them anyway.
  return <AppShell
    user={user}
    subtitle={t('portal.title')}
    navLabel={t('app.mainNavigation')}
    activeId={tab}
    onNavigate={(id) => navigate(buildHash(id))}
    sidebarContent={<>
      <div className="sidebar-label">{t('app.businessOperation')}</div>
      <div className="partner-operation">{operationName(user.sector, language)}</div>
    </>}
    eyebrow={t('portal.title')}
    title={operationName(user.sector, language)}
    online={online}
    onRefresh={() => setReloadKey((key) => key + 1)}
    onLogout={onLogout}
    onChangePassword={() => changeOwnPassword().catch((changeError) => setError(changeError.message))}
    notices={notices}
    onOpenNotice={openNotice}
    onMarkAllNotices={markAllNotices}
    fetchJson={fetchJson}
    accountLines={[t('role.partner'), t('partners.viewOnly')]}
  >
    <Banners message={message} error={error} onDismissError={clearError} onDismissMessage={() => setMessage('')} />
    <ErrorBoundary resetKey={tab}>
      <Suspense fallback={<ViewLoading />}>
        <PartnerPortal
          key={reloadKey}
          user={user}
          fetchJson={fetchJson}
          language={language}
          t={t}
          tab={tab}
          onTab={(id) => navigate(buildHash(id))}
          onError={setError}
          onMessage={setMessage}
          download={download}
          ReportView={ReportBody}
        />
      </Suspense>
    </ErrorBoundary>
  </AppShell>;
}

// ---- the internal application -----------------------------------------------

function InternalWorkspace({ token, user, onLogout, onExpired, onSessionRenewed, welcome, onWelcomeShown }) {
  const { language, t } = useI18n();
  const dialog = useDialog();
  const [route, navigate] = useHashRoute();
  const { fetchJson, upload, download, openFile, online } = useApi(token, onExpired);
  const changeOwnPassword = useOwnPasswordChange(fetchJson, onSessionRenewed);
  const isDirector = user.role === 'super-admin';
  const isManager = user.role === 'manager';
  // The General Manager reads the whole internal organisation and settles the
  // issues that reach them, but assigns, approves and raises nothing the
  // Director alone does -- every page they get is a reading page or theirs.
  const isGeneral = user.role === 'general-manager';
  // Work is assigned by the Director and asked for by a manager. A team member
  // follows their operation's work but raises nothing; the API refuses them too.
  const canAddActivity = isDirector || isManager;

  // ---- data ------------------------------------------------------------------
  // 'loading' only until the first successful load. After that every refresh
  // happens behind the page: an action no longer swaps the whole view for a
  // spinner, which threw away scroll position and half-typed inputs.
  const [loadState, setLoadState] = useState('loading');
  const [refreshing, setRefreshing] = useState(false);
  const [summary, setSummary] = useState({ summary: {}, sectors });

  const [projects, setProjects] = useState([]);
  const [activities, setActivities] = useState([]);
  const [managers, setManagers] = useState([]);
  // Everybody who can be handed work: this operation's managers and its team
  // members. A separate list from `managers`, which answers "who runs this?" and
  // must keep meaning that.
  const [people, setPeople] = useState([]);
  const [register, setRegister] = useState(emptyRegister);
  const [approvalQueue, setApprovalQueue] = useState(emptyQueue);
  const [partnerRegister, setPartnerRegister] = useState(emptyPartnerRegister);
  // What partners wrote to the Director. Only the Director asks for it.
  const [partnerInbox, setPartnerInbox] = useState({ unread: 0, threads: [] });
  const [rate, setRate] = useState(fallbackRate);
  // Secondary lists that failed to load. A failure is shown as a failure with a
  // retry, never as an empty list that looks like "nothing to do".
  const [issues, setIssues] = useState({});

  // ---- feedback --------------------------------------------------------------
  const [message, setMessage] = useState(welcome || '');
  const [error, setError] = useState('');
  useEffect(() => { if (welcome) onWelcomeShown(); }, [welcome, onWelcomeShown]);
  const [actionBusy, runAction] = useBusy();
  const notify = useCallback((text) => { setError(''); setMessage(text); }, []);
  const fail = useCallback((text) => { setMessage(''); setError(text); }, []);
  const clearMessage = useCallback(() => setMessage(''), []);
  const clearError = useCallback(() => setError(''), []);

  // ---- page state ------------------------------------------------------------
  const [selectedProjectId, setSelectedProjectId] = useState('');
  // One operation, or '' for all of them -- set by the operation links under
  // the logo (#/activities?operation=mining) or by the register's own select.
  const [activityOperation, setActivityOperation] = useState('');
  const [sectorFilter, setSectorFilter] = useState('All');
  const [projectSearch, setProjectSearch] = useState('');
  const [projectForm, setProjectForm] = useState(emptyProject);
  // The work package the form below the register is editing, or null when the
  // form is adding a new one. One form for both, so the two cannot drift.
  const [editingProject, setEditingProject] = useState(null);
  const [activityForm, setActivityForm] = useState(emptyActivity);
  const [accountForm, setAccountForm] = useState(emptyAccount);
  const [userSearch, setUserSearch] = useState('');
  const [userRoleFilter, setUserRoleFilter] = useState('All');
  // A team member's register opens on their own work. Scoping is by business
  // operation, so "All" handed them every activity in Farming -- hundreds of
  // other people's rows with their own three buried somewhere inside. The whole
  // operation is still one choice away in the same dropdown.
  const [activityStatusFilter, setActivityStatusFilter] = useState(
    user.role === 'staff' ? 'Assigned to me' : 'All'
  );
  const [activitySearch, setActivitySearch] = useState('');
  const [registerPage, setRegisterPage] = useState(emptyRegisterPage);
  const [activityDetail, setActivityDetail] = useState(null);
  const [report, setReport] = useState(null);
  // The exact query the report on screen was generated from, so an export can
  // never be of a different period than the one being read.
  const [reportQueryUsed, setReportQueryUsed] = useState('');
  const [reportMode, setReportMode] = useState('weekly');
  const [reportRange, setReportRange] = useState(defaultReportRange);
  // Which slice of the register the report covers. 'All' is everything the
  // reader may see, which is what a report always used to be.
  const [reportOperation, setReportOperation] = useState('All');
  const [reportProject, setReportProject] = useState('All');
  const [reportBusy, setReportBusy] = useState(false);

  // ---- navigation -------------------------------------------------------------
  // The badge is the number of records personally held up by this account. It
  // comes from the API's own count of the same predicate the queue runs, so the
  // two can never drift apart.
  const approvalCount = summary.summary?.approvalsAwaitingMe ?? approvalQueue.total ?? 0;
  // A menu is a list of a person's job, not a list of the software's features.
  //
  // Every account used to get almost the same nine or ten items, and the
  // difference between a team member and a manager was which buttons were hidden
  // once they got there. So a team member had "Projects" (nothing they can do),
  // "Other requests" (cannot decide, cannot raise -- the server answers 403),
  // "Monthly plan" (every control hidden, the operation's budget on show) and
  // "Reports" (a whole-operation budget export). Four of their seven items led
  // nowhere. Each role now gets the pages it works in and nothing else.
  let navItems;
  if (isDirector) {
    // The Director runs the whole organisation, so they do see every page --
    // but in named groups rather than one "More" pile, so the daily pages and
    // the set-up pages are not the same kind of thing on the same list.
    navItems = [
      // No "Needs my approval" page: the Director sets the month and the
      // managers work against it, so on the live system that page never had
      // anything in it (0 activities, 0 trips, 0 month-end reports against 160
      // recorded days, October 2026). The rare thing that does wait for them --
      // a month-end report, an activity or trip sent for approval -- is on Home,
      // drawn only when it exists. Removed at the Director's request.
      ['dashboard', t('nav.home'), approvalCount, 'main', t('nav.home')],
      ['monthly', t('nav.monthlyPlans'), 0, 'main', t('nav.shortBudget')],
      ['activities', t('nav.activities'), 0, 'main', t('nav.activities')],
      ['movements', t('nav.trips'), 0, 'main', t('nav.shortTrips')],
      // Project 5, the boutique: a workspace of its own, which the Director
      // oversees entirely (every figure, every approval).
      // The badge is what the Boutique Manager has put in front of the
      // Director directly: adjustments, voids, reports and issues to answer.
      ['boutique', t('nav.boutique'), summary.summary?.boutiquePending || 0, 'main', t('nav.boutique')],
      // Farming Management: the Director oversees it and sets its budget; the
      // day-to-day approvals are the Farming Manager's, so no badge here.
      ['farming', t('nav.farming'), 0, 'main', t('nav.farming')],
      ['reports', t('nav.reports'), 0, 'review'],
      ['projects', t('nav.projects'), 0, 'manage'],
      ['users', t('nav.users'), 0, 'manage'],
      ['partners', t('nav.partners'), partnerInbox.unread, 'manage']
    ];
  } else if (isGeneral) {
    // The General Manager: second in the line. Their job is the internal
    // organisation -- the issues coming up it, the months and the reports --
    // so those are their pages; the chart and the teams are on their Home. Approvals, Other requests, Projects,
    // People and Partners are the Director's and are not offered.
    navItems = [
      ['dashboard', t('nav.home'), 0, 'main', t('nav.home')],
      ['monthly', t('nav.monthlyPlans'), 0, 'main', t('nav.shortBudget')],
      ['activities', t('nav.activities'), 0, 'review'],
      ['reports', t('nav.reports'), 0, 'review'],
      // The boutique, read-only for them like every other operation.
      ['boutique', t('nav.boutique'), 0, 'review'],
      // The farm, read-only for them too.
      ['farming', t('nav.farming'), 0, 'review']
    ];
  } else if (isManager) {
    // A manager's job is the month they were given: the plan is the front door,
    // then what needs their approval, then the wider register. Projects is gone
    // -- every control on it is the Director's, so it was a read-only page that
    // repeated what the plan and the register already say.
    //
    // "My plan" is what the Director expects of them; "My work" is the register
    // of what they are actually doing. The two used to be "My month" and "All
    // work", which named the software's objects rather than the manager's two
    // questions.
    //
    // Now it is only that: the Director decided a manager sees their monthly
    // plan and works on it, and Home shows the last day they recorded with an
    // Edit -- nothing more. Approvals, the work register, trips, reports and
    // requests are the Director's; every record stays in the database and in
    // the Director's pages. A manager following an old link to one of them
    // lands on Home (see `view` below).
    //
    // The organisation added one page that is also the manager's job: the
    // issues their teams raise to them, which they settle or pass up to the
    // General Manager. Their teams are on Home, beside the month they run.
    navItems = [
      ['dashboard', t('nav.home'), 0, 'main', t('nav.home')],
      ['monthly', t('nav.myPlan'), 0, 'main', t('nav.shortMyPlan')],
      // The Boutique Manager's shop (Project 5): only for the manager whose
      // operation it is, or one covering every operation.
      ...(worksInBoutique(user) ? [['boutique', t('nav.boutique'), 0, 'main', t('nav.boutique')]] : []),
      // The Farming Manager's farm, badged with the team's expenses waiting
      // for their approval.
      ...(worksOnFarm(user) ? [['farming', t('nav.farming'), summary.summary?.farmPending || 0, 'main', t('nav.farming')]] : [])
    ];
  } else {
    // A team member has one job: the work they were given. Two pages, and the
    // first one is the list of it.
    //
    // Plus somewhere to raise a problem -- which goes to their project
    // manager, not into a void. Their team is on My work.
    navItems = [
      ['dashboard', t('nav.myWork'), 0, 'main', t('nav.myWork')],
      ['activities', t('nav.myActivities'), 0, 'main', t('nav.myActivities')],
      // A boutique cashier's till (Project 5).
      ...(worksInBoutique(user) ? [['boutique', t('nav.boutique'), 0, 'main', t('nav.boutique')]] : []),
      // A farm team member records the day's production here.
      ...(worksOnFarm(user) ? [['farming', t('nav.farming'), 0, 'main', t('nav.farming')]] : [])
    ];
  }
  // The bar along the bottom of a phone. Someone who works in Movements &
  // Facilitation gets their trips in it; a team member gets their two pages and
  // no "More" pile behind them.
  // The boutique's own people get their shop in the bar: it is their job,
  // not something to look for behind "More".
  const bottomNav = isDirector
    ? ['dashboard', 'monthly', 'activities', 'reports']
    : isGeneral
      ? ['dashboard', 'monthly', 'activities', 'reports']
      : isManager
        ? ['dashboard', 'monthly', ...(worksInBoutique(user) ? ['boutique'] : []), ...(worksOnFarm(user) ? ['farming'] : [])]
        : ['dashboard', 'activities', ...(worksInBoutique(user) ? ['boutique'] : []), ...(worksOnFarm(user) ? ['farming'] : [])];
  // An address naming a page this account does not have -- a manager following
  // a Director's link to #/users -- lands on the home page instead of a blank page.
  // A manager has no work register, but they do open single records: the work
  // a team member handed in for their check, from Home or a notification. That
  // one address is let through, and the page shows the record and nothing else.
  const recordOnly = isManager && route.view === 'activities' && Boolean(route.id) && route.id !== 'new';
  const view = navItems.some(([id]) => id === route.view) || recordOnly ? route.view : 'dashboard';
  const routeId = route.id;
  // #/activities/new is the add form, not a record called "new".
  const creatingActivity = view === 'activities' && routeId === 'new' && canAddActivity;
  const activeRouteActivity = view === 'activities' && routeId !== 'new' ? routeId : null;
  const currentActivityRoute = useRef(activeRouteActivity);
  currentActivityRoute.current = activeRouteActivity;

  useEffect(() => {
    if (route.view !== view) navigate(buildHash(view), { replace: true });
  }, [route.view, view, navigate]);

  // ---- loading ----------------------------------------------------------------
  // Each load is numbered and only the newest may write, so two refreshes that
  // cross in flight cannot leave the older data on screen.
  // What the system has told this account, with the unread count. Loaded with
  // everything else and after every action, and by itself in between.
  const { notices, refreshNotices, openNotice, markAllNotices } = useNotices(fetchJson, 40, navigate, fail, user);
  const latestLoad = useRef(0);
  const lastLoadedAt = useRef(0);

  const loadData = useCallback(async () => {
    const requestNumber = ++latestLoad.current;
    setRefreshing(true);
    const results = await Promise.allSettled([
      fetchJson('/api/summary'), fetchJson('/api/projects'), fetchJson('/api/activities?limit=200'),
      fetchJson('/api/managers'), fetchJson('/api/approval-queue'),
      fetchJson('/api/people'),
      // Only the Director may read these two registers; nobody else is asked
      // for them, rather than being refused and the refusal ignored.
      isDirector ? fetchJson('/api/users') : Promise.resolve(emptyRegister),
      isDirector ? fetchJson('/api/partners') : Promise.resolve(emptyPartnerRegister),
      fetchJson('/api/rates'),
      refreshNotices(),
      isDirector ? fetchJson('/api/partner-comments') : Promise.resolve({ unread: 0, threads: [] })
    ]);
    if (requestNumber !== latestLoad.current) return;
    setRefreshing(false);

    const [summaryResult, projectResult, activityResult, managerResult, queueResult, peopleResult, userResult, partnerResult, rateResult, , inboxResult] = results;
    const criticalFailure = [summaryResult, projectResult, activityResult].find((result) => result.status === 'rejected');
    if (criticalFailure) {
      setLoadState((current) => (current === 'ready' ? 'ready' : 'failed'));
      fail(criticalFailure.reason.message);
      return;
    }

    lastLoadedAt.current = Date.now();
    setSummary(summaryResult.value);
    setProjects(projectResult.value);
    setActivities(activityResult.value);
    setManagers(managerResult.status === 'fulfilled' ? managerResult.value : []);
    setPeople(peopleResult.status === 'fulfilled' ? peopleResult.value : []);
    setApprovalQueue(queueResult.status === 'fulfilled' ? queueResult.value : emptyQueue);
    setRegister(userResult.status === 'fulfilled' ? userResult.value : emptyRegister);
    setPartnerRegister(partnerResult.status === 'fulfilled' ? partnerResult.value : emptyPartnerRegister);
    setPartnerInbox(inboxResult.status === 'fulfilled' ? inboxResult.value : { unread: 0, threads: [] });
    if (rateResult.status === 'fulfilled') setRate(rateResult.value);
    setIssues({
      managers: managerResult.status === 'rejected',
      queue: queueResult.status === 'rejected',
      users: userResult.status === 'rejected',
      partners: partnerResult.status === 'rejected'
    });
    setLoadState('ready');

    // A project can disappear between loads -- deleted, or moved to a sector
    // this user does not cover. The register filter and the form's project are
    // reconciled separately: an empty filter means "All projects", a choice and
    // not a vanished id, and treating it as vanished locked the register to the
    // first project on every refresh.
    const visibleProjects = projectResult.value;
    const isVisible = (projectId) => visibleProjects.some((project) => project.id === projectId);
    setSelectedProjectId((current) => (current && !isVisible(current) ? '' : current));
    setActivityForm((current) => {
      if (current.projectId && isVisible(current.projectId)) return current;
      const fallback = visibleProjects[0] || null;
      return {
        ...current,
        projectId: fallback?.id || '',
        sector: fallback?.sector || current.sector,
        // The preset category list is per sector, and so is the set of managers
        // who may be handed the work, so a change clears both.
        ...(fallback && fallback.sector !== current.sector ? { categoryChoice: '', category: '', assignedTo: '' } : {})
      };
    });
  }, [fetchJson, isDirector, fail, refreshNotices]);

  useEffect(() => { loadData(); }, [loadData]);

  // ---- the activity register, page by page ---------------------------------------
  const latestRegister = useRef(0);
  const registerItems = useRef(0);
  registerItems.current = registerPage.items.length;
  const registerQuery = useMemo(() => {
    const params = new URLSearchParams({ paged: '1' });
    if (activityStatusFilter === 'Awaiting review') params.set('awaiting', 'review');
    else if (activityStatusFilter === 'My work') params.set('awaiting', 'work');
    else if (activityStatusFilter === 'Final check') params.set('awaiting', 'final-check');
    else if (activityStatusFilter === 'To check') params.set('awaiting', 'check');
    else if (activityStatusFilter === 'Manager check') params.set('awaiting', 'manager-check');
    else if (activityStatusFilter === 'Assigned to me') params.set('assignedTo', 'me');
    else if (activityStatusFilter !== 'All') params.set('status', activityStatusFilter);
    if (selectedProjectId) params.set('projectId', selectedProjectId);
    if (activityOperation) params.set('sector', activityOperation);
    if (activitySearch.trim()) params.set('search', activitySearch.trim());
    return params.toString();
  }, [activityStatusFilter, selectedProjectId, activityOperation, activitySearch]);

  // mode 'reset' starts again from the first page (filters changed); 'more'
  // appends the next page; 'refresh' re-reads everything already shown, so a
  // change made on page three does not throw the reader back to page one.
  const loadRegister = useCallback(async (mode = 'reset') => {
    const requestNumber = ++latestRegister.current;
    const offset = mode === 'more' ? registerItems.current : 0;
    const limit = mode === 'refresh' ? Math.min(200, Math.max(REGISTER_PAGE, registerItems.current)) : REGISTER_PAGE;
    setRegisterPage((current) => ({ ...current, loading: true, failed: false, ...(mode === 'reset' ? { items: [] } : {}) }));
    try {
      const page = await fetchJson(`/api/activities?${registerQuery}&limit=${limit}&offset=${offset}`);
      if (requestNumber !== latestRegister.current) return;
      setRegisterPage((current) => ({
        items: mode === 'more' ? [...current.items, ...page.items] : page.items,
        hasMore: page.hasMore,
        loading: false,
        failed: false
      }));
    } catch (registerError) {
      if (requestNumber !== latestRegister.current) return;
      setRegisterPage((current) => ({ ...current, loading: false, failed: true }));
      console.warn('The activity register could not be loaded:', registerError.message);
    }
  }, [fetchJson, registerQuery]);

  // Typing in the search box waits for a pause before asking the server.
  useEffect(() => {
    if (view !== 'activities') return undefined;
    const timer = setTimeout(() => loadRegister('reset'), activitySearch ? 300 : 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, registerQuery]);

  // Every refresh of the application's data refreshes the register too while
  // it is on screen, so a change made from its detail shows in its row.
  const registerVisible = useRef(false);
  registerVisible.current = view === 'activities';
  const refreshRegister = useRef(loadRegister);
  refreshRegister.current = loadRegister;
  useEffect(() => {
    if (registerVisible.current && lastLoadedAt.current) refreshRegister.current('refresh');
  }, [activities]);

  // Moving to another page starts it clean -- at the top, with the old page's
  // banners gone -- and refreshes what the badge and the lists show, unless
  // they were loaded moments ago.
  const firstView = useRef(true);
  useEffect(() => {
    if (firstView.current) { firstView.current = false; return; }
    setMessage('');
    setError('');
    window.scrollTo({ top: 0 });
    document.getElementById('page-title')?.focus({ preventScroll: true });
    if (Date.now() - lastLoadedAt.current > 15000) loadData();
  }, [view, loadData]);

  // ---- the open activity --------------------------------------------------------

  // The review screen wants the record, its evidence, its trail and what has
  // actually been spent against it. Both requests travel together so the
  // remaining balance on screen always matches the expenses listed beside it.
  const loadActivityDetail = useCallback(async (activityId) => {
    const [detail, spending] = await Promise.all([
      fetchJson(`/api/activities/${encodeURIComponent(activityId)}`),
      // A user who may read the activity may read its expenses; if that ever
      // fails, the screen still opens without the money section.
      fetchJson(`/api/activities/${encodeURIComponent(activityId)}/expenses`).catch(() => null)
    ]);
    return {
      ...detail,
      expenses: spending?.expenses || [],
      expenseSummary: spending
        ? { approvedBudget: spending.approvedBudget, totalSpent: spending.totalSpent, remaining: spending.remaining }
        : null
    };
  }, [fetchJson]);

  // Clicking A and then B quickly must end on B, whichever answer lands last.
  const latestDetail = useRef(0);
  const showActivity = useCallback(async (activityId) => {
    const requestNumber = ++latestDetail.current;
    try {
      const detail = await loadActivityDetail(activityId);
      if (requestNumber === latestDetail.current && currentActivityRoute.current === activityId) setActivityDetail(detail);
    } catch (openError) {
      if (requestNumber !== latestDetail.current) return;
      fail(openError.message);
      navigate(buildHash('activities'), { replace: true });
    }
  }, [loadActivityDetail, fail, navigate]);

  // The open activity is the one in the address. Back closes it; a shared link
  // opens it.
  useEffect(() => {
    if (!activeRouteActivity) {
      latestDetail.current += 1;
      setActivityDetail(null);
      return;
    }
    showActivity(activeRouteActivity);
  }, [activeRouteActivity, showActivity]);

  const openActivity = (activityId) => navigate(buildHash('activities', activityId));
  const closeActivity = () => navigate(buildHash(recordOnly ? 'dashboard' : 'activities'));

  // After a change: the lists always, the detail only if it is still the one
  // being read -- approving from the dashboard must not quietly open a review
  // that then appears the next time the Activities page is visited.
  const refreshActivity = async (activityId) => {
    await Promise.all([
      currentActivityRoute.current === activityId ? showActivity(activityId) : null,
      loadData()
    ]);
  };

  // A home tile opens the register already filtered to what it counted:
  // #/activities?filter=work or ?filter=final-check.
  const filterFromAddress = view === 'activities' ? route.query.get('filter') : null;
  const operationFromAddress = view === 'activities' ? route.query.get('operation') : null;
  useEffect(() => {
    if (!operationFromAddress) return;
    // A fresh look at one operation's work: every status, every project in it.
    setActivityOperation(BUSINESS_OPERATIONS.some((operation) => operation.id === operationFromAddress) ? operationFromAddress : '');
    setActivityStatusFilter(user.role === 'staff' ? 'Assigned to me' : 'All');
    setSelectedProjectId('');
    navigate(buildHash('activities'), { replace: true });
  }, [operationFromAddress, navigate, user.role]);
  useEffect(() => {
    if (!filterFromAddress) return;
    const fromAddress = { work: 'My work', 'final-check': 'Final check', 'to-check': 'To check', 'manager-check': 'Manager check' };
    setActivityStatusFilter(fromAddress[filterFromAddress] || 'All');
    navigate(buildHash('activities'), { replace: true });
  }, [filterFromAddress, navigate]);

  // ---- actions ------------------------------------------------------------------
  // Every change goes through runAction, so a second click while the first is
  // still with the server is ignored instead of sent twice.
  const act = (task) => (...args) => runAction(() => task(...args));

  // Stable: the evidence lists inside the modules receive it.
  const openEvidenceFile = useCallback((path) => {
    openFile(path).catch((fileError) => fail(fileError.message));
  }, [openFile, fail]);

  // Suspend and Recover are one press each, no questions: both are undone by
  // the other, and nothing the person recorded is touched. A suspended
  // account is signed out at once and then offers Recover or Delete
  // permanently on its row.
  const setAccountStatus = act(async (account, status) => {
    const suspending = status === 'suspended';
    setError('');
    try {
      await fetchJson(`/api/users/${account.id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
      notify(fill(t(suspending ? 'msg.suspended' : 'msg.reactivated'), { name: account.name }));
      await loadData();
    } catch (statusError) { fail(statusError.message); }
  });

  // Delete permanently is offered only on a suspended account, and asks one
  // question -- "are you sure?" -- with what happens said in plain words.
  // Nothing to type and nobody to choose: whatever the person was still
  // running stays as it is, and the next person added with the same role
  // and operation continues it (takeOverWaitingWork in routes/users.js). The answer is shown in a box
  // in front of the Director, not only in the banner at the top.
  const deleteAccount = act(async (account) => {
    const sure = await dialog.confirm({
      title: fill(t('msg.deleteTitle'), { name: account.name }),
      message: t('msg.deleteBody'),
      confirmLabel: t('action.deletePermanently'),
      danger: true
    });
    if (!sure) return;
    setError('');
    try {
      const result = await fetchJson(`/api/users/${account.id}`, { method: 'DELETE', body: JSON.stringify({}) });
      let message = fill(t(result.outcome === 'removed' ? 'msg.deletedRemoved' : 'msg.deletedClosed'), { name: account.name, count: result.records });
      notify(message);
      await loadData();
      await dialog.notice({ title: t('msg.deleteDone'), message, confirmLabel: t('dialog.ok') });
    } catch (deleteError) {
      await dialog.notice({ title: t('msg.deleteNotDone'), message: deleteError.message, confirmLabel: t('dialog.ok') });
    }
  });

  // An employee who forgot their password is given a new temporary one, made
  // here and shown to the Director once so it can be read to them. Nobody can
  // look up anyone's real password -- only its bcrypt hash is stored -- and this
  // one stops mattering the moment they sign in, because must_change_password
  // makes them choose their own.
  const resetPassword = act(async (account) => {
    const agreed = await dialog.confirm({
      title: t('action.forgotPassword'),
      message: fill(t('msg.passwordFor'), { name: account.name, username: account.username }),
      confirmLabel: t('action.giveNewPassword')
    });
    if (!agreed) return;
    setError('');
    const next = temporaryPassword();
    try {
      await fetchJson(`/api/users/${account.id}/password`, { method: 'PATCH', body: JSON.stringify({ password: next }) });
      loadData();
      await dialog.notice({
        title: fill(t('msg.passwordUpdated'), { name: account.name }),
        message: fill(t('msg.newPasswordShow'), { name: account.name, username: account.username, password: next }),
        confirmLabel: t('dialog.ok')
      });
    } catch (resetError) { fail(resetError.message); }
  });

  // One route carries both the manager and the working area, because the two
  // have to agree: a user under a manager who covers another area would be on a
  // team whose records they cannot open.
  const saveAssignment = async (account, changes) => {
    setError('');
    try {
      const result = await fetchJson(`/api/users/${account.id}/assignment`, { method: 'PATCH', body: JSON.stringify(changes) });
      notify(`${account.name}: ${serverText(result.message, t) || t('msg.saved')}`);
    } catch (assignmentError) {
      fail(assignmentError.message);
    }
    // Reloaded either way: on a refusal it puts the cell back to what was saved.
    await loadData();
  };

  // Moving a user to another area drops a manager who does not work there,
  // rather than leaving the pair inconsistent and the save refused -- so it is
  // confirmed first. A manager's operations arrive as a list (they may run
  // several, or [ALL_OPERATIONS]); a team member's as their one operation.
  const changeUserSector = act(async (account, choice) => {
    const chosen = Array.isArray(choice) ? choice : [choice];
    const area = chosen.includes(ALL_OPERATIONS) ? t('user.allOperations') : chosen.map(sectorName).join(', ');
    const confirmed = await dialog.confirm({
      title: t('msg.moveUserTitle'),
      message: fill(t('msg.moveUserBody'), { name: account.name, area }),
      confirmLabel: t('dialog.confirm')
    });
    if (!confirmed) return;
    const manager = managers.find((candidate) => candidate.id === account.managerId);
    // A manager who works in every new operation keeps the person; one confined
    // to an operation being left does not.
    const keepsManager = manager && (chosen.includes(ALL_OPERATIONS)
      ? manager.coversAllSectors
      : chosen.every((operation) => worksIn(manager, operation)));
    await saveAssignment(account, {
      ...(Array.isArray(choice) ? { sectors: chosen } : { sector: choice }),
      managerId: keepsManager ? manager.id : null
    });
  });

  const chooseFormProject = (projectId) => {
    const project = projects.find((item) => item.id === projectId);
    setActivityForm((current) => {
      const sector = project?.sector || current.sector;
      // The preset category list is sector specific, and a manager only works
      // one area, so a sector change invalidates both the category and the pick
      // of who carries the work out.
      const keepSector = sector === current.sector;
      return {
        ...current, projectId, sector,
        categoryChoice: keepSector ? current.categoryChoice : '',
        category: keepSector ? current.category : '',
        assignedTo: keepSector ? current.assignedTo : ''
      };
    });
  };

  const showProjectActivities = (projectId) => {
    setSelectedProjectId(projectId);
    navigate(buildHash('activities'));
  };

  const submit = (event, url, body, success, reset, onCreated) => {
    event.preventDefault();
    return runAction(async () => {
      setError('');
      let result;
      try {
        result = await fetchJson(url, { method: 'POST', body: JSON.stringify(body) });
      } catch (submitError) {
        fail(submitError.message);
        return;
      }
      reset(result);
      notify(success);
      onCreated?.(result);
      await loadData();
    });
  };

  // ---- expenses -----------------------------------------------------------------

  // Section 5: the manager records what was really spent. The API checks it
  // against the remaining approved budget and refuses anything over it, so an
  // over-budget attempt comes back as the message the workflow specifies.
  // The expense first, then its receipt linked to it. If the expense is saved
  // but the receipt is not, the reader is told exactly that -- the money is
  // recorded, and the receipt can be added again under Receipts and proof.
  const recordExpense = act(async (activity, expense, reset, receipts = []) => {
    setError('');
    let result;
    try {
      result = await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/expenses`, {
        method: 'POST', body: JSON.stringify(expense)
      });
    } catch (expenseError) { fail(expenseError.message); return; }
    reset?.();
    const recorded = fill(t('msg.expenseRecorded'), { amount: formatUsd(result.expense.amount), remaining: formatUsd(result.remaining) });
    if (receipts.length) {
      const formData = new FormData();
      formData.append('kind', 'Receipt');
      formData.append('evidenceType', 'payment');
      formData.append('expenseId', String(result.expense.id));
      formData.append('note', expense.description || '');
      receipts.forEach((file) => formData.append('files', file));
      try {
        await upload(`/api/activities/${encodeURIComponent(activity.id)}/evidence`, formData);
        notify(`${recorded} ${t('msg.receiptAttached')}`);
      } catch (uploadError) {
        fail(fill(t('msg.expenseSavedReceiptFailed'), { reason: uploadError.message }));
      }
    } else {
      notify(recorded);
    }
    await refreshActivity(activity.id);
  });

  // Section 13: only the Director removes a financial record, and the API
  // refuses anyone else regardless of what is on screen.
  const removeExpense = act(async (activity, expense) => {
    const confirmed = await dialog.confirm({
      title: t('msg.removeExpenseTitle'),
      message: fill(t('msg.removeExpenseBody'), { amount: formatUsd(expense.amount), date: formatDate(expense.spentOn) }),
      confirmLabel: t('action.remove'),
      danger: true
    });
    if (!confirmed) return;
    setError('');
    try {
      const result = await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/expenses/${expense.id}`, { method: 'DELETE' });
      notify(serverText(result.message, t) || t('msg.saved'));
      await refreshActivity(activity.id);
    } catch (removeError) { fail(removeError.message); }
  });

  // ---- the review and approval decisions ----------------------------------------

  const saveDecision = act(async (activity, decision) => {
    setError('');
    try {
      const result = await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/decision`, { method: 'PATCH', body: JSON.stringify(decision) });
      notify(result.budgetAdjustment
        ? fill(t('msg.decisionSavedBudget'), { requested: formatUsd(result.requestedBudget), approved: formatUsd(result.approvedBudget) })
        : t('msg.decisionSaved'));
      await refreshActivity(activity.id);
    } catch (decisionError) { fail(decisionError.message); }
  });

  // Approve or reject, taken by the person the record names. The API checks the
  // caller is that person; this only carries the decision there.
  const sendActivityApproval = async (activity, body) => {
    setError('');
    try {
      const result = await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/approval`, { method: 'PATCH', body: JSON.stringify(body) });
      if (body.action === 'approve') {
        notify(result.approvedBudget !== null && result.approvedBudget !== result.requestedBudget
          ? fill(t('msg.approvedBudget'), { requested: formatUsd(result.requestedBudget), approved: formatUsd(result.approvedBudget) })
          : t('msg.approvedStart'));
      } else {
        notify(t('msg.rejected'));
      }
      await refreshActivity(activity.id);
    } catch (approvalError) { fail(approvalError.message); }
  };
  const decideActivityApproval = act(sendActivityApproval);

  const sendMovementApproval = async (movement, body) => {
    setError('');
    try {
      await fetchJson(`/api/movements/${encodeURIComponent(movement.id)}/approval`, { method: 'PATCH', body: JSON.stringify(body) });
      notify(fill(body.action === 'approve' ? t('msg.movementApproved') : t('msg.movementRejected'), { ref: movement.ref }));
      await loadData();
    } catch (approvalError) { fail(approvalError.message); }
  };

  // Approve or reject straight from the queue, without opening the record. A
  // rejection still has to say why.
  const decideFromQueue = act(async (item, action) => {
    const isMovement = Boolean(item.ref);
    const label = isMovement ? `${item.ref} — ${item.purpose}` : item.activity;
    const rejecting = action === 'reject';
    const text = await dialog.prompt({
      title: rejecting ? t('approval.reject') : t('approval.approve'),
      message: label,
      label: rejecting ? t('msg.rejectReason') : t('msg.approveNote'),
      required: rejecting,
      multiline: true,
      danger: rejecting,
      confirmLabel: rejecting ? t('approval.reject') : t('approval.approve')
    });
    if (text === null) return;
    const body = rejecting ? { action: 'reject', rejectionReason: text } : { action: 'approve', adminNote: text };
    await (isMovement ? sendMovementApproval(item, body) : sendActivityApproval(item, body));
  });

  const changeActivityStatus = act(async (activity, status) => {
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
      notify(fill(t('msg.statusMoved'), { status: t(`status.${status}`) }));
      await refreshActivity(activity.id);
    } catch (actionError) { fail(actionError.message); }
  });

  const submitCompletion = act(async (activity) => {
    const note = await dialog.prompt({
      title: t('action.submitCompleted'),
      message: activity.activity,
      label: t('review.noteForDirector'),
      multiline: true,
      confirmLabel: t('action.submitCompleted')
    });
    if (note === null) return;
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/completion`, { method: 'POST', body: JSON.stringify({ note }) });
      notify(t('msg.completionSubmitted'));
      await refreshActivity(activity.id);
    } catch (completionError) { fail(completionError.message); }
  });

  // Handing the work to a different manager, or moving the deadline. Only the
  // fields that actually changed travel: the API refuses a save that asks for
  // nothing, and an unchanged field would still stamp the trail.
  const saveActivityAssignment = act(async (activity, changes) => {
    setError('');
    try {
      const result = await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/assignment`, { method: 'PATCH', body: JSON.stringify(changes) });
      notify(result.assignedToName
        ? fill(result.deadline ? t('msg.assignmentSavedBy') : t('msg.assignmentSaved'), { name: result.assignedToName, date: formatDate(result.deadline) })
        : t('msg.assignmentNobody'));
      await refreshActivity(activity.id);
    } catch (assignError) { fail(assignError.message); }
  });

  // Resolves true only once the files are stored, so the upload form keeps the
  // chosen files when it fails and the reader does not have to pick them again.
  const uploadActivityEvidence = (activity, formData) => runAction(async () => {
    setError('');
    try {
      const saved = await upload(`/api/activities/${encodeURIComponent(activity.id)}/evidence`, formData);
      notify(fill(t('msg.filesAttached'), { count: saved.length }));
      await refreshActivity(activity.id);
      return true;
    } catch (uploadError) {
      fail(uploadError.message);
      return false;
    }
  });

  const removeActivityEvidence = act(async (activity, evidence) => {
    const confirmed = await dialog.confirm({
      title: t('msg.removeEvidenceTitle'),
      message: fill(t('msg.removeEvidenceBody'), { name: evidence.originalName }),
      confirmLabel: t('action.remove'),
      danger: true
    });
    if (!confirmed) return;
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/evidence/${evidence.id}`, { method: 'DELETE' });
      notify(t('msg.evidenceRemoved'));
      await refreshActivity(activity.id);
    } catch (evidenceError) { fail(evidenceError.message); }
  });

  const deleteProject = act(async (project) => {
    const confirmed = await dialog.confirm({
      title: t('msg.deleteTitle'),
      message: `${project.name}. ${t('msg.deleteProjectBody')}`,
      confirmLabel: t('action.delete'),
      danger: true
    });
    if (!confirmed) return;
    setError('');
    try {
      await fetchJson(`/api/projects/${encodeURIComponent(project.id)}`, { method: 'DELETE' });
      notify(t('msg.projectDeleted'));
      await loadData();
    } catch (deleteError) { fail(deleteError.message); }
  });

  // The review stays open until the deletion is confirmed and done; cancelling
  // leaves the reader exactly where they were.
  // The Director's final check, in the words of the step rather than a status
  // dropdown: done, or back to the manager with what to fix.
  const finishActivity = act(async (activity) => {
    const confirmed = await dialog.confirm({
      title: t('action.markDone'),
      message: `${activity.activity}. ${t('msg.markDoneBody')}`,
      confirmLabel: t('action.markDone')
    });
    if (!confirmed) return;
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/decision`, { method: 'PATCH', body: JSON.stringify({ status: 'Completed' }) });
      notify(t('msg.markedDone'));
      await refreshActivity(activity.id);
    } catch (finishError) { fail(finishError.message); }
  });

  // A manager putting right what the Director sent back, or their own draft.
  // The record keeps its project, operation and rate; the money is read back
  // as it stands, because a correction may not move it (the API refuses).
  const editActivity = act(async (activity, changes) => {
    setError('');
    const usd = Number(changes.costUsd ?? activity.requestedBudget);
    const rwfPerUsd = activity.costUsd > 0 ? activity.costRwf / activity.costUsd : 0;
    const cdfPerUsd = activity.costUsd > 0 ? activity.costCdf / activity.costUsd : 0;
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}`, {
        method: 'PUT',
        body: JSON.stringify({
          projectId: activity.projectId,
          sector: activity.sector,
          signed: activity.signed,
          materials: activity.materials || '',
          ...changes,
          costUsd: usd,
          costRwf: usd * rwfPerUsd,
          costCdf: usd * cdfPerUsd
        })
      });
      notify(activity.status === 'Needs Correction' ? t('msg.correctionSaved') : t('msg.activityUpdated'));
      await refreshActivity(activity.id);
      return true;
    } catch (editError) {
      fail(editError.message);
      return false;
    }
  });

  const sendBackActivity = act(async (activity) => {
    const reason = await dialog.prompt({
      title: t('action.sendBack'),
      message: activity.activity,
      label: t('msg.sendBackReason'),
      required: true,
      // The API refuses a shorter reason (MIN_CORRECTION_NOTE in
      // server/routes/activities.js): the manager has to be able to act on it.
      minLength: MIN_CORRECTION_NOTE,
      multiline: true,
      confirmLabel: t('action.sendBack')
    });
    if (reason === null) return;
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/decision`, {
        method: 'PATCH', body: JSON.stringify({ status: 'Needs Correction', adminNote: reason })
      });
      notify(t('msg.sentBack'));
      await refreshActivity(activity.id);
    } catch (sendBackError) { fail(sendBackError.message); }
  });

  // A project manager's check of a team member's finished work: pass it on to
  // the Director, or send it back with what to fix (same floor as the
  // Director's own send-back, which the API holds to as well).
  const managerCheckActivity = act(async (activity, accept) => {
    let note = '';
    if (accept) {
      const confirmed = await dialog.confirm({
        title: t('action.passToDirector'),
        message: `${activity.activity}. ${t('msg.passToDirectorBody')}`,
        confirmLabel: t('action.passToDirector')
      });
      if (!confirmed) return;
    } else {
      note = await dialog.prompt({
        title: t('action.sendBack'),
        message: activity.activity,
        label: t('msg.sendBackReason'),
        required: true,
        minLength: MIN_CORRECTION_NOTE,
        multiline: true,
        confirmLabel: t('action.sendBack')
      });
      if (note === null) return;
    }
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/check`, {
        method: 'POST', body: JSON.stringify({ accept, note })
      });
      notify(accept ? t('msg.passedToDirector') : t('msg.sentBack'));
      await refreshActivity(activity.id);
    } catch (checkError) { fail(checkError.message); }
  });

  // Refused or cancelled work comes back for a decision -- or, when it never
  // needed one, straight back to Approved.
  const reopenActivity = act(async (activity) => {
    const reason = await dialog.prompt({
      title: t('action.reopen'),
      message: activity.activity,
      label: t('field.reason'),
      required: true,
      multiline: true,
      confirmLabel: t('action.reopen')
    });
    if (reason === null) return;
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/decision`, {
        method: 'PATCH',
        body: JSON.stringify({ status: activity.approvalRequired ? 'Pending Approval' : 'Approved', adminNote: reason })
      });
      notify(t('msg.reopened'));
      await refreshActivity(activity.id);
    } catch (reopenError) { fail(reopenError.message); }
  });

  // The manager says which day they are doing the work. The Director's deadline
  // is set from the assignment form and is not touched here.
  const scheduleActivity = act(async (activity, scheduledFor) => {
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/schedule`, {
        method: 'PATCH', body: JSON.stringify({ scheduledFor: scheduledFor || null })
      });
      notify(scheduledFor ? fill(t('msg.dateSet'), { date: formatDate(scheduledFor) }) : t('msg.dateCleared'));
      await refreshActivity(activity.id);
    } catch (dateError) { fail(dateError.message); }
  });

  const sendDraft = act(async (activity) => {
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/submit`, { method: 'PATCH' });
      notify(t('msg.activitySubmitted'));
      await refreshActivity(activity.id);
    } catch (sendError) { fail(sendError.message); }
  });

  const deleteActivity = act(async (activity) => {
    const confirmed = await dialog.confirm({
      title: t('msg.deleteTitle'),
      message: `${activity.activity}. ${t('msg.deleteActivityBody')}`,
      confirmLabel: t('action.delete'),
      danger: true
    });
    if (!confirmed) return;
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}`, { method: 'DELETE' });
      notify(t('msg.activityDeleted'));
      if (currentActivityRoute.current === activity.id) closeActivity();
      await loadData();
    } catch (deleteError) { fail(deleteError.message); }
  });

  // Edit opens the work package in the add form, filled in, and scrolls to it.
  // Budget, spending and progress are not on it: they are summed from the
  // activities, never typed.
  const startEditProject = (project) => {
    setEditingProject(project);
    setProjectForm({
      name: project.name, sector: project.sector, location: project.location, owner: project.owner,
      status: project.status, category: project.category || '',
      managerId: project.managerId ? String(project.managerId) : ''
    });
    requestAnimationFrame(() => document.getElementById('project-form')?.scrollIntoView({ behavior: 'smooth' }));
  };
  const stopEditProject = () => { setEditingProject(null); setProjectForm(emptyProject); };
  const saveProjectEdit = (event) => {
    event.preventDefault();
    return runAction(async () => {
      setError('');
      try {
        await fetchJson(`/api/projects/${encodeURIComponent(editingProject.id)}`, {
          method: 'PUT',
          body: JSON.stringify({ ...projectForm, managerId: projectForm.managerId || null })
        });
      } catch (saveError) { fail(saveError.message); return; }
      stopEditProject();
      notify(t('msg.projectUpdated'));
      await loadData();
    });
  };

  const assignManager = act(async (projectId, managerId) => {
    setError('');
    try {
      await fetchJson(`/api/projects/${encodeURIComponent(projectId)}/manager`, { method: 'PATCH', body: JSON.stringify({ managerId: managerId || null }) });
      notify(t('msg.projectManagerUpdated'));
    } catch (assignmentError) { fail(assignmentError.message); }
    await loadData();
  });

  // ---- external business partner access ------------------------------------

  // Invite someone outside the organisation and give them exactly one business
  // operation to follow, view only. Resolves true once saved, so the form only
  // clears on success.
  // The Director's answer reaches the one partner whose thread it is.
  const replyToPartner = (thread, body) => runAction(async () => {
    setError('');
    try {
      const result = await fetchJson(`/api/partner-comments/${thread.id}/replies`, { method: 'POST', body: JSON.stringify({ body }) });
      setPartnerInbox((current) => ({
        unread: result.unread,
        threads: current.threads.map((item) => (item.id === thread.id ? result.thread : item))
      }));
      notify(t('msg.replySent'));
      return true;
    } catch (replyError) {
      fail(replyError.message);
      return false;
    }
  });

  const markPartnerThreadRead = act(async (thread) => {
    try {
      const result = await fetchJson(`/api/partner-comments/${thread.id}/read`, { method: 'PATCH' });
      setPartnerInbox((current) => ({
        unread: result.unread,
        threads: current.threads.map((item) => (item.id === thread.id ? { ...item, unreadByDirector: 0 } : item))
      }));
    } catch (readError) { fail(readError.message); }
  });

  // Where the invitation went: emailed, or -- when email is not set up or the
  // mail service refused it -- the link itself, for the Director to send on.
  const showInvitation = (partner, sent) => dialog.notice({
    title: t(sent.emailed ? 'msg.inviteEmailedTitle' : 'msg.inviteLinkTitle'),
    message: sent.emailed
      ? fill(t('msg.inviteEmailed'), { name: partner.name, email: sent.email })
      : fill(t('msg.inviteLink'), { name: partner.name, email: sent.email, link: sent.link }),
    confirmLabel: t('dialog.ok')
  });

  const invitePartner = (form) => runAction(async () => {
    setError('');
    try {
      const result = await fetchJson('/api/partners', { method: 'POST', body: JSON.stringify({ ...form, language }) });
      notify(fill(t('msg.partnerInvited'), { name: result.name, operation: (result.operations || [result.operation]).map((id) => operationName(id, language)).join(', ') }));
      await loadData();
      if (result.invitationResult) await showInvitation(result, result.invitationResult);
      return true;
    } catch (inviteError) {
      fail(inviteError.message);
      return false;
    }
  });

  const reinvitePartner = act(async (partner) => {
    setError('');
    try {
      const result = await fetchJson(`/api/partners/${partner.id}/invite`, { method: 'POST', body: JSON.stringify({ language }) });
      await loadData();
      await showInvitation(result, result.invitationResult);
    } catch (inviteError) { fail(inviteError.message); }
  });

  // Moving the operation moves everything they can read, on their next request,
  // so it is confirmed rather than applied the instant the select changes.
  // The whole set is sent, never a single toggle, so two quick clicks cannot
  // leave the grants half-applied.
  const changePartnerOperation = act(async (partner, operations) => {
    const confirmed = await dialog.confirm({
      title: t('msg.partnerOperationTitle'),
      message: fill(t('msg.partnerOperationBody'), { name: partner.name, operation: operations.map((id) => operationName(id, language)).join(', ') }),
      confirmLabel: t('dialog.confirm')
    });
    if (!confirmed) return;
    setError('');
    try {
      const result = await fetchJson(`/api/partners/${partner.id}/operations`, { method: 'PATCH', body: JSON.stringify({ operations }) });
      notify(serverText(result.message, t));
    } catch (changeError) { fail(changeError.message); }
    await loadData();
  });

  // The partner as an organisation, and what they are shown project by
  // project. Two requests, profile then projects, and only what changed: the
  // project list narrows everything the partner reads, so it is only sent when
  // it actually moved.
  const savePartnerSharing = (partner, { organization, contactId, projectIds }) => runAction(async () => {
    setError('');
    try {
      if (organization !== partner.organization || (contactId || null) !== (partner.contactId || null)) {
        await fetchJson(`/api/partners/${partner.id}/profile`, { method: 'PATCH', body: JSON.stringify({ organization, contactId: contactId || null }) });
      }
      const before = (partner.projects || []).map((project) => project.id).sort().join(',');
      if ([...projectIds].sort().join(',') !== before) {
        await fetchJson(`/api/partners/${partner.id}/projects`, { method: 'PUT', body: JSON.stringify({ projectIds }) });
      }
      notify(t('msg.saved'));
      await loadData();
      return true;
    } catch (saveError) {
      fail(saveError.message);
      return false;
    }
  });

  const changePartnerStatus = act(async (partner, status) => {
    if (status !== 'active') {
      const confirmed = await dialog.confirm({
        title: status === 'suspended' ? t('msg.partnerSuspendTitle') : t('msg.revokeTitle'),
        message: fill(t('msg.partnerStatusBody'), { name: partner.name }),
        confirmLabel: status === 'suspended' ? t('partners.suspend') : t('partners.revoke'),
        danger: true
      });
      if (!confirmed) return;
    }
    setError('');
    try {
      const result = await fetchJson(`/api/partners/${partner.id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });
      notify(serverText(result.message, t));
      await loadData();
    } catch (statusError) { fail(statusError.message); }
  });

  const resetPartnerPassword = act(async (partner) => {
    const next = await dialog.password({
      title: t('partners.resetPassword'),
      message: fill(t('msg.passwordFor'), { name: partner.name, username: partner.username }),
      confirmLabel: t('action.changePassword')
    });
    if (next === null) return;
    setError('');
    try {
      const result = await fetchJson(`/api/partners/${partner.id}/password`, { method: 'PATCH', body: JSON.stringify({ password: next }) });
      notify(serverText(result.message, t));
    } catch (resetError) { fail(resetError.message); }
  });

  const removePartner = act(async (partner) => {
    const confirmed = await dialog.confirm({
      title: t('msg.removePartnerTitle'),
      message: `${partner.name}. ${t('msg.removePartnerBody')}`,
      confirmLabel: t('partners.remove'),
      danger: true
    });
    if (!confirmed) return;
    setError('');
    try {
      const result = await fetchJson(`/api/partners/${partner.id}`, { method: 'DELETE' });
      notify(serverText(result.message, t));
      await loadData();
    } catch (removeError) { fail(removeError.message); }
  });

  // The Director's control over what leaves the organisation. An approved
  // record in an operation is visible to that operation's partners unless it is
  // switched off here.
  const setActivityVisibility = act(async (activity, externallyVisible) => {
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/visibility`, {
        method: 'PATCH', body: JSON.stringify({ externallyVisible })
      });
      notify(externallyVisible ? t('msg.visibleToPartners') : t('msg.hiddenFromPartners'));
      await refreshActivity(activity.id);
    } catch (visibilityError) { fail(visibilityError.message); }
  });

  // ---- budget change requests ----------------------------------------------

  // A manager cannot move a budget the Director set; they ask, with a reason.
  // Resolves true once sent, so the form keeps what was typed on a refusal.
  const requestBudgetChange = (activity, body) => runAction(async () => {
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/budget-requests`, { method: 'POST', body: JSON.stringify(body) });
      notify(t('msg.budgetRequestSent'));
      await refreshActivity(activity.id);
      return true;
    } catch (requestError) {
      fail(requestError.message);
      return false;
    }
  });

  const decideBudgetRequest = act(async (activity, request, status) => {
    const declining = status === 'Declined';
    const note = await dialog.prompt({
      title: declining ? t('budget.declineTitle') : t('budget.approveTitle'),
      message: `${formatUsd(request.currentBudget)} → ${formatUsd(request.requestedAmount)} · ${request.reason}`,
      label: declining ? t('msg.declineReason') : t('msg.noteForRequester'),
      required: declining,
      multiline: true,
      danger: declining,
      confirmLabel: declining ? t('action.decline') : t('approval.approve')
    });
    if (note === null) return;
    setError('');
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/budget-requests/${request.id}`, {
        method: 'PATCH', body: JSON.stringify({ status, decisionNote: note })
      });
      notify(declining ? t('msg.budgetRequestDeclined') : t('msg.budgetRequestApproved'));
      await refreshActivity(activity.id);
    } catch (decisionError) { fail(decisionError.message); }
  });

  // ---- reports -------------------------------------------------------------

  const reportQuery = (mode = reportMode, range = reportRange) => {
    const period = mode === 'monthly' ? `period=monthly&month=${encodeURIComponent(range.month)}`
      : mode === 'custom' ? `period=custom&start=${encodeURIComponent(range.start)}&end=${encodeURIComponent(range.end)}`
        // Any day inside the week; the API widens it to Monday-Sunday.
        : `period=weekly&start=${encodeURIComponent(range.week)}`;
    // Left out entirely when nothing was narrowed, so the request is the one
    // the API has always answered.
    const operation = reportOperation !== 'All' ? `&operation=${encodeURIComponent(reportOperation)}` : '';
    const project = reportProject !== 'All' ? `&project=${encodeURIComponent(reportProject)}` : '';
    return `${period}${operation}${project}`;
  };

  const requestReport = async () => {
    setError('');
    setReportBusy(true);
    const query = reportQuery();
    try {
      setReport(await fetchJson(`/api/reports/activities?${query}`));
      setReportQueryUsed(query);
    } catch (reportError) {
      setReport(null);
      fail(reportError.message);
    } finally {
      setReportBusy(false);
    }
  };

  // Opening Reports shows this week's report straight away, rather than an
  // empty page waiting for a press on Generate. Once per visit to the page;
  // changing the dates or the operation still needs Generate.
  const reportOpenedOnce = useRef(false);
  useEffect(() => {
    if (view !== 'reports') { reportOpenedOnce.current = false; return; }
    if (reportOpenedOnce.current || report || reportBusy) return;
    reportOpenedOnce.current = true;
    requestReport();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  // The export runs the same scoped query on the server, so a manager's file
  // holds their own working area and nothing more -- and it is the query the
  // report on screen came from, so the file matches what is being read.
  const exportReport = async (format) => {
    if (!report || !reportQueryUsed) return;
    setError('');
    setReportBusy(true);
    try {
      // Named after what is in it, matching the name the server sets, so three
      // operations' reports do not land in the downloads folder as three files
      // that differ only by the moment they were saved.
      const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
      const subject = report.scope?.projectName ? `${slug(report.scope.projectName)}-`
        : report.scope?.sector ? `${slug(report.scope.sector)}-` : '';
      // The language the reader is reading in goes with the request: the file
      // is written in it, headings, dates and all. The exports used to be
      // English only -- and the exported file is the copy that gets printed and
      // carried to the meeting, so it was the one copy the reader could not
      // read. The server takes it from here rather than from the account,
      // because the language is this browser's choice.
      await download(
        `/api/reports/activities/export?format=${format}&${reportQueryUsed}&language=${encodeURIComponent(language)}`,
        `report-${subject}${report.period.start}-to-${report.period.end}.${format}`
      );
      notify(fill(t('msg.reportDownloaded'), { format: format === 'xlsx' ? 'Excel' : 'PDF' }));
    } catch (exportError) {
      fail(exportError.message);
    } finally {
      setReportBusy(false);
    }
  };

  // Everything about one project in one ZIP -- its full report as PDF and
  // Excel, every recorded day and weekly plan, the discussion and every photo
  // and receipt -- in the language being read. The Director's only, as every
  // export is (server/routes/projectArchive.js refuses anyone else).
  const [archivingProject, setArchivingProject] = useState(null);
  const downloadProjectArchive = async (project) => {
    setError('');
    setArchivingProject(project.id);
    try {
      const slug = String(project.name || project.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project';
      await download(
        `/api/reports/projects/${encodeURIComponent(project.id)}/archive?language=${encodeURIComponent(language)}`,
        `project-${slug}.zip`
      );
      notify(t('msg.projectDownloaded'));
    } catch (archiveError) {
      fail(archiveError.message);
    } finally {
      setArchivingProject(null);
    }
  };

  // ---- derived lists -----------------------------------------------------------

  const filteredProjects = useMemo(() => projects.filter((project) => {
    const matchesSector = sectorFilter === 'All' || project.sector === sectorFilter;
    const term = projectSearch.trim().toLowerCase();
    return matchesSector && (!term || [project.name, project.location, project.owner, project.category].some((value) => String(value || '').toLowerCase().includes(term)));
  }), [projects, sectorFilter, projectSearch]);

  const filteredUsers = useMemo(() => {
    const term = userSearch.trim().toLowerCase();
    return register.users.filter((account) => (userRoleFilter === 'All' || account.role === userRoleFilter)
      && (!term || [account.name, account.username, account.managerName, ...operationsOf(account).map(sectorName), roleName(account.role, t)]
        .some((value) => String(value || '').toLowerCase().includes(term))));
  }, [register.users, userSearch, userRoleFilter, t]);

  // "Awaiting review" is the Director's queue: undecided requests, finished work
  // handed back, and budget changes waiting for an answer. It is a view over the
  // records, not a status of its own -- the same one the API's awaiting=review runs.
  const awaitingReview = (activity) => activity.status === 'Pending Approval'
    || (activity.completionSubmittedAt && activity.status !== 'Completed')
    || activity.pendingBudgetRequests > 0;

  const reviewQueue = useMemo(() => activities.filter(awaitingReview), [activities]);
  // The manager's own queue, soonest deadline first, because that is the order
  // the work is due. Anything without a deadline sits at the end.
  const myAssignments = useMemo(() => activities
    .filter((activity) => activity.assignedTo === user.id && OPEN_ASSIGNMENT_STATUSES.includes(activity.status))
    .sort((left, right) => (left.deadline || '9999-12-31').localeCompare(right.deadline || '9999-12-31')),
  [activities, user.id]);
  const formProject = projects.find((project) => project.id === activityForm.projectId);
  const usd = Number(activityForm.costUsd || 0);
  // A sector manager may only file against their own sector; the API enforces
  // the same rule, this just keeps the unusable options out of the dropdown.
  const sectorOptions = useMemo(
    () => (!isDirector && !user.coversAllSectors && operationsOf(user).length
      ? sectors.filter((sector) => worksIn(user, sector.id))
      : sectors),
    [isDirector, user]
  );

  // Four figures everyone gets, and a fifth that depends on who is reading it:
  // the Director sees the size of the organisation, a manager sees the work
  // sitting on their own desk.
  const dashboardMetrics = [
    [t('metric.projects'), summary.summary?.totalProjects || 0],
    [t('metric.activitiesInProgress'), summary.summary?.activeOperations || 0],
    [t('metric.completionRate'), `${summary.summary?.completionRate || 0}%`],
    ...(typeof summary.summary?.registeredUsers === 'number' ? [[t('metric.registeredUsers'), summary.summary.registeredUsers]] : []),
    // The API counts only what is actually waiting on the manager -- work they
    // have not accepted, and work sent back -- not everything they hold.
    ...(isDirector ? [] : [[t('metric.needingYourAction'), summary.summary?.activitiesAssignedToMe || 0]])
  ];

  const pageTitle = navItems.find(([id]) => id === view)?.[1];
  // The operations under the logo: all four for anybody who oversees them all,
  // otherwise the ones this account works in. Each opens that operation's
  // activities; a manager, who has no activity register, opens their month.
  const brandOperations = isDirector || isGeneral || user.coversAllSectors ? null : operationsOf(user);
  const brandLinks = BUSINESS_OPERATIONS
    .filter((operation) => !brandOperations || brandOperations.includes(operation.id))
    .map((operation) => ({
      id: operation.id,
      label: operationName(operation.id, language),
      // The boutique's chip opens the shop, whoever is looking: its work is
      // not in the activity register or a monthly plan.
      onClick: () => navigate(isRetailOperation(operation.id)
        ? buildHash('boutique')
        : isManager ? buildHash('monthly') : `${buildHash('activities')}?operation=${operation.id}`)
    }));
  const go = (id, filter) => navigate(filter ? `${buildHash(id)}?filter=${encodeURIComponent(filter)}` : buildHash(id));
  const addActivity = () => navigate(buildHash('activities', 'new'));
  const coversMovements = runsTrips(user);
  const canAddMovement = isDirector || (isManager && coversMovements);
  // Stable, because the modules key their loading effects on them.
  const openPlanRoute = useCallback((planId) => navigate(buildHash('monthly', planId)), [navigate]);
  const closePlanRoute = useCallback(() => navigate(buildHash('monthly')), [navigate]);
  const openMovementRoute = useCallback((movementId) => navigate(buildHash('movements', movementId)), [navigate]);
  const closeMovementRoute = useCallback(() => navigate(buildHash('movements')), [navigate]);
  // The boutique's own addresses: #/boutique/<tab>, with the open record in
  // the query (?sale=12). Stable, like the others, because the module keys
  // its effects on it.
  const boutiqueNavigate = useCallback((tab, params) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params || {})) if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
    const search = query.toString();
    navigate(`${buildHash('boutique', tab === 'overview' ? null : tab)}${search ? `?${search}` : ''}`);
  }, [navigate]);
  // The farm's addresses: #/farming/<tab>.
  const farmingNavigate = useCallback((tab) => {
    navigate(buildHash('farming', tab === 'today' ? null : tab));
  }, [navigate]);
  const openQueueItem = (item) => (item.ref ? navigate(buildHash('movements', item.id)) : openActivity(item.id));
  const onModuleChanged = useCallback(() => { loadData(); }, [loadData]);


  // ---- the page ------------------------------------------------------------------

  let content;
  if (loadState === 'loading') {
    content = <div className="loading-state"><span className="spinner" />{t('app.loading')}</div>;
  } else if (loadState === 'failed') {
    content = <div className="empty-state load-issue">
      <strong>{t('app.loadFailed')}</strong>
      <button className="primary-btn" type="button" onClick={() => { setLoadState('loading'); loadData(); }}>{t('action.retry')}</button>
    </div>;
  } else if (view === 'dashboard' && isGeneral) {
    content = <><GeneralManagerHome
      user={user}
      summary={summary.summary}
      sectorRows={summary.sectorBreakdown}
      fetchJson={fetchJson}
      reloadKey={summary}
      onGo={go}
      onMessage={notify}
      onError={fail}
      onChanged={onModuleChanged}
    />
    {/* The General Manager reads the partners' discussions (answering them
        is the Director's and the project managers'). */}
    <DiscussionInbox fetchJson={fetchJson} onMessage={notify} onError={fail} hideWhenEmpty />
    </>;
  } else if (view === 'dashboard') {
    content = <><Home
      user={user}
      summary={summary.summary}
      sectorRows={summary.sectorBreakdown}
      approvalItems={issues.queue ? [] : [...approvalQueue.activities, ...approvalQueue.movements]}
      approvalCount={approvalCount}
      fetchJson={fetchJson}
      reloadKey={summary}
      canAddActivity={canAddActivity}
      canAddMovement={canAddMovement}
      rate={rate}
      busy={actionBusy}
      onGo={go}
      onAddActivity={addActivity}
      onAddMovement={() => navigate(buildHash('movements', 'new'))}
      onOpenActivity={openActivity}
      onStartWork={(activity) => changeActivityStatus(activity, 'In Progress')}
      onOpenQueueItem={openQueueItem}
      onDecide={decideFromQueue}
      onOpenPlan={openPlanRoute}
      notices={notices}
      onOpenNotice={openNotice}
    />
    {/* A project manager runs their teams from Home, beside the month they
        work; a team member sees their team, who leads it and who they report
        to. The Director's teams are on Projects. */}
    {!isDirector && <TeamsSection user={user} fetchJson={fetchJson} onMessage={notify} onError={fail}
      onChanged={onModuleChanged} reloadKey={summary} />}
    {/* A project manager answers the partners of their projects from Home.
        Shown only when there is a conversation, so a manager with no partner
        has nothing new on their page. */}
    {isManager && <DiscussionInbox fetchJson={fetchJson} onMessage={notify} onError={fail} hideWhenEmpty />}
    </>;
  } else if (view === 'projects') {
    content = <>
      <section className="toolbar-row">
        <div className="filter-group">
          <label className="sr-only" htmlFor="project-sector-filter">{t('app.businessOperation')}</label>
          <select id="project-sector-filter" value={sectorFilter} onChange={(event) => setSectorFilter(event.target.value)}><option value="All">{t('app.allOperations')}</option>{sectors.map((sector) => <option key={sector.id} value={sector.id}>{sectorName(sector.id)}</option>)}</select>
          <label className="sr-only" htmlFor="project-search">{t('form.searchProjects')}</label>
          <input id="project-search" type="search" placeholder={t('form.searchProjects')} value={projectSearch} onChange={(event) => setProjectSearch(event.target.value)} />
        </div>
        {isDirector && <button className="primary-btn" type="button" onClick={() => document.getElementById('project-form')?.scrollIntoView({ behavior: 'smooth' })}>{t('form.addProject')}</button>}
      </section>
      <Panel title={t('panel.projectRegister')} subtitle={`${filteredProjects.length}`}>
        <ProjectTable projects={filteredProjects} managers={managers} isDirector={isDirector} busy={actionBusy} onShowActivities={showProjectActivities} onAssign={assignManager} onEdit={startEditProject} onDelete={deleteProject} onOpenWorkspace={() => navigate(buildHash('boutique'))} onDownload={isDirector ? downloadProjectArchive : null} archiving={archivingProject} empty={t('empty.noProjectsMatch')} />
      </Panel>
      {isDirector && <ProjectForm form={projectForm} setForm={setProjectForm} managers={managers} busy={actionBusy}
        editing={editingProject} onCancel={stopEditProject}
        onSubmit={editingProject
          ? saveProjectEdit
          : (event) => submit(event, '/api/projects', projectForm, t('msg.projectAdded'), () => setProjectForm(emptyProject))} />}
      {/* The teams that work each project, run beside the projects themselves. */}
      {isDirector && <TeamsSection user={user} fetchJson={fetchJson} onMessage={notify} onError={fail}
        onChanged={onModuleChanged} reloadKey={summary} />}
    </>;
  } else if (view === 'activities') {
    content = <>
      {!recordOnly && <section className="context-strip">
        {/* Each role is told what this page is FOR them. A team member used to be
            shown the manager's description of it. */}
        <div><span className="eyebrow">{t('activities.eyebrow')}</span>
          <h2>{isDirector || isManager || isGeneral ? t('activities.title') : t('nav.myActivities')}</h2>
          <p>{isDirector ? t('activities.directorBlurb') : isGeneral ? t('activities.generalBlurb') : isManager ? t('activities.managerBlurb') : t('activities.staffBlurb')}</p></div>
        {canAddActivity && <button className="primary-btn" type="button" onClick={addActivity}>{isDirector ? t('action.assignActivity') : t('action.raiseActivity')}</button>}
      </section>}

      {creatingActivity && <DetailView onClose={closeActivity} label={isDirector ? t('action.assignActivity') : t('action.raiseActivity')}>
        <ActivityForm
          form={activityForm} setForm={setActivityForm} projects={projects} onChooseProject={chooseFormProject}
          selectedProject={formProject} managers={people.length ? people : managers}
          isDirector={isDirector} usd={usd} rate={rate} busy={actionBusy}
          onCancel={closeActivity}
          onSubmit={(event) => {
            const { categoryChoice, ...payload } = activityForm;
            return submit(
              event, '/api/activities',
              // Work the Director hands out no longer waits for the manager to
              // accept it: a manager has no approval page any more, so the
              // acceptance would never come. The Director's assignment is the
              // decision.
              { ...payload, ...(isDirector ? { approvalRequired: false } : {}), costRwf: round2(usd * rate.rwfPerUsd), costCdf: round2(usd * rate.cdfPerUsd) },
              isDirector ? t('msg.activityAssigned') : t('msg.activitySubmitted'),
              (result) => { setActivityForm({ ...emptyActivity, projectId: result.projectId, sector: result.sector }); },
              (result) => navigate(buildHash('activities', result.id), { replace: true })
            );
          }}
        />
      </DetailView>}

      {activityDetail && activeRouteActivity && activityDetail.activity.id === activeRouteActivity && <DetailView onClose={closeActivity} label={activityDetail.activity.activity}>
        <ActivityReview
          detail={activityDetail}
          user={user}
          onOpenFile={openEvidenceFile}
          busy={actionBusy}
          sectorLabel={sectorName}
          managers={people.length ? people : managers}
          onClose={closeActivity}
          onDecision={saveDecision}
          onEdit={editActivity}
          onStatus={changeActivityStatus}
          onAssign={saveActivityAssignment}
          onUpload={uploadActivityEvidence}
          onRemoveEvidence={removeActivityEvidence}
          onSubmitCompletion={submitCompletion}
          onApprove={decideActivityApproval}
          onReject={(record) => decideFromQueue(record, 'reject')}
          onVisibility={setActivityVisibility}
          onRecordExpense={recordExpense}
          onRemoveExpense={removeExpense}
          onRequestBudget={requestBudgetChange}
          onDecideBudget={decideBudgetRequest}
          onDelete={deleteActivity}
          onSendDraft={sendDraft}
          onSchedule={scheduleActivity}
          onFinish={finishActivity}
          onSendBack={sendBackActivity}
          onManagerCheck={managerCheckActivity}
          onReopen={reopenActivity}
        />
      </DetailView>}

      {!recordOnly && <><section className="toolbar-row"><div className="filter-group">
        {user.role !== 'staff' && <>
        <label className="sr-only" htmlFor="activity-status-filter">{t('table.status')}</label>
        <select id="activity-status-filter" value={activityStatusFilter} onChange={(event) => setActivityStatusFilter(event.target.value)}>
          <option value="All">{t('form.allStatuses')}</option>
          {!isDirector && !isGeneral && <option value="My work">{t('home.tileWork')}</option>}
          {/* Finished work at each of its two checks: the project manager's, then the Director's. */}
          {user.role === 'manager' && <option value="To check">{t('home.tileToCheck')}</option>}
          {(isDirector || isGeneral) && <option value="Manager check">{t('home.tileManagerChecks')}</option>}
          <option value="Final check">{t('home.tileChecks')}</option>
          <option value="Awaiting review">{t('activities.awaitingReview')}</option>
          {!isDirector && !isGeneral && <option value="Assigned to me">{t('activities.assignedToMe')}</option>}
          {ACTIVITY_STATUSES.map((status) => <option key={status} value={status}>{t(`status.${status}`)}</option>)}
        </select>
        <label className="sr-only" htmlFor="activity-operation-filter">{t('app.businessOperation')}</label>
        <select id="activity-operation-filter" value={activityOperation} onChange={(event) => { setActivityOperation(event.target.value); setSelectedProjectId(''); }}>
          <option value="">{t('app.allOperations')}</option>
          {BUSINESS_OPERATIONS.filter((operation) => !brandOperations || brandOperations.includes(operation.id))
            .map((operation) => <option key={operation.id} value={operation.id}>{operationName(operation.id, language)}</option>)}
        </select>
        <label className="sr-only" htmlFor="activity-project-filter">{t('field.project')}</label>
        <select id="activity-project-filter" value={selectedProjectId} onChange={(event) => setSelectedProjectId(event.target.value)}><option value="">{t('form.allProjects')}</option>{projects.filter((project) => !activityOperation || project.sector === activityOperation).map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select>
        </>}
        <label className="sr-only" htmlFor="activity-search">{t('form.searchActivities')}</label>
        <input id="activity-search" type="search" placeholder={t('form.searchActivities')} value={activitySearch} onChange={(event) => setActivitySearch(event.target.value)} />
      </div></section>

      <Panel title={t('panel.activityRegister')} subtitle={registerPage.loading && !registerPage.items.length ? t('app.loading') : `${registerPage.items.length}${registerPage.hasMore ? '+' : ''}`}>
        {registerPage.failed && !registerPage.items.length
          ? <LoadIssue onRetry={() => loadRegister('reset')} />
          : registerPage.loading && !registerPage.items.length
            ? <div className="loading-state compact-loading"><span className="spinner" />{t('app.loading')}</div>
            : <ActivityTable
              activities={registerPage.items}
              isDirector={isDirector}
              own={user.role === 'staff'}
              openId={activeRouteActivity}
              onOpen={openActivity}
              empty={t('empty.noActivitiesMatch')}
            />}
        {registerPage.hasMore && <div className="load-more-row">
          <button className="secondary-btn" type="button" disabled={registerPage.loading} onClick={() => loadRegister('more')}>
            {registerPage.loading ? t('app.loading') : t('action.loadMore')}
          </button>
        </div>}
      </Panel></>}

    </>;
  } else if (view === 'reports') {
    content = <>
      <ReportsSection
        fetchJson={fetchJson}
        mode={reportMode}
        range={reportRange}
        report={report}
        busy={reportBusy}
        sectorLabel={sectorName}
        operation={reportOperation}
        project={reportProject}
        operationOptions={sectorOptions}
        // Only the chosen operation's projects, so the two pickers cannot be
        // set to a combination the server would refuse.
        projectOptions={projects.filter((item) => reportOperation === 'All' || item.sector === reportOperation)}
        onOperationChange={(next) => {
          setReportOperation(next);
          // A project of the operation being left is no longer a valid choice.
          setReportProject('All');
          setReport(null);
        }}
        onProjectChange={(next) => { setReportProject(next); setReport(null); }}
        onModeChange={(next) => { setReportMode(next); setReport(null); }}
        // A report is a reading of one period. Once the range moves it no
        // longer describes what the pickers show, so it is cleared.
        onRangeChange={(changes) => { setReportRange((current) => ({ ...current, ...changes })); setReport(null); }}
        onGenerate={requestReport}
        // Taking a copy away -- a file or a printout -- is the Director's
        // alone; a manager reads the report on screen. The export route
        // refuses anyone else, so hiding the buttons is courtesy, not the rule.
        onExport={isDirector ? exportReport : null}
        onPrint={isDirector ? () => window.print() : null}
        onClose={() => setReport(null)}
      />
    </>;
  } else if (view === 'users') {
    content = <>
      <div className="metric-grid metric-grid-5">
        <Metric label={t('metric.registeredUsers')} value={register.total} />
        <Metric label={t('metric.operationManagers')} value={register.roleCounts?.manager || 0} />
        <Metric label={t('metric.teamMembers')} value={register.roleCounts?.staff || 0} />
        <Metric label={t('metric.withoutManager')} value={register.unassigned || 0} />
        {/* A manager who covers every operation covers this one too, so they
            count here as well -- matching on sector alone read their NULL
            sector as covering nothing and left every operation uncovered. */}
        <Metric label={t('metric.operationsWithoutManager')} value={sectors.filter((sector) => !register.users.some((account) => account.role === 'manager' && worksIn(account, sector.id))).length} />
      </div>
      <section className="toolbar-row"><div className="filter-group">
        <label className="sr-only" htmlFor="user-role-filter">{t('field.role')}</label>
        <select id="user-role-filter" value={userRoleFilter} onChange={(event) => setUserRoleFilter(event.target.value)}>
          <option value="All">{t('form.allRoles')}</option>
          <option value="super-admin">{t('role.super-admin')}</option>
          <option value="general-manager">{t('role.general-manager')}</option>
          <option value="manager">{t('role.manager')}</option>
          <option value="staff">{t('role.staff')}</option>
        </select>
        <label className="sr-only" htmlFor="user-search">{t('form.searchUsers')}</label>
        <input id="user-search" type="search" placeholder={t('form.searchUsers')} value={userSearch} onChange={(event) => setUserSearch(event.target.value)} />
      </div><button className="primary-btn" type="button" onClick={() => document.getElementById('account-form')?.scrollIntoView({ behavior: 'smooth' })}>{t('form.addUser')}</button></section>
      <Panel title={t('panel.userManagement')} subtitle={`${filteredUsers.length} / ${register.total}`}>
        {issues.users
          ? <LoadIssue onRetry={loadData} />
          : <UserTable users={filteredUsers} managers={managers} currentUserId={user.id} busy={actionBusy} language={language} onChangeSector={changeUserSector} onResetPassword={resetPassword} onSetStatus={setAccountStatus} onDelete={deleteAccount} empty={t('empty.noAccountsMatch')} />}
      </Panel>
      <AccountForm form={accountForm} setForm={setAccountForm} managers={managers}
        generalManagers={register.users.filter((account) => account.role === 'general-manager' && account.status === 'active')} busy={actionBusy} language={language} onSubmit={(event) => submit(event, '/api/users', accountPayload(accountForm), t('msg.accountCreated'), () => setAccountForm(emptyAccount))} />
      {/* Who reports to whom is a fact about the people, so it is set here. */}
      <OrganizationSection user={user} fetchJson={fetchJson} onMessage={notify} onError={fail}
        onChanged={onModuleChanged} reloadKey={summary} />
    </>;
  } else if (view === 'monthly') {
    content = <MonthlyPlans
      user={user}
      fetchJson={fetchJson}
      upload={upload}
      onOpenFile={openEvidenceFile}
      managers={managers}
      projects={projects}
      people={people}
      rate={rate}
      planId={routeId}
      startCreating={view === 'monthly' && route.query.get('filter') === 'create'}
      onStartWork={(activity) => changeActivityStatus(activity, 'In Progress')}
      onOpenActivity={openActivity}
      onOpenPlan={openPlanRoute}
      onClosePlan={closePlanRoute}
      onChanged={onModuleChanged}
      onMessage={notify}
      onError={fail}
    />;
  } else if (view === 'partners') {
    content = issues.partners
      ? <Panel title={t('nav.partners')}><LoadIssue onRetry={loadData} /></Panel>
      : <><DiscussionInbox fetchJson={fetchJson} onMessage={notify} onError={fail} /><ExternalPartners
        register={partnerRegister}
        language={language}
        t={t}
        busy={actionBusy}
        onInvite={invitePartner}
        onReinvite={reinvitePartner}
        onChangeOperation={changePartnerOperation}
        projects={projects}
        contacts={register.users.filter((account) => account.status === 'active'
          && ['super-admin', 'general-manager', 'manager'].includes(account.role))}
        onSaveSharing={savePartnerSharing}
        onChangeStatus={changePartnerStatus}
        onResetPassword={resetPartnerPassword}
        onRemove={removePartner}
        inbox={partnerInbox}
        onReply={replyToPartner}
        onMarkRead={markPartnerThreadRead}
      /></>;
  } else if (view === 'movements') {
    content = <MovementModule
      user={user}
      onOpenFile={openEvidenceFile}
      fetchJson={fetchJson}
      upload={upload}
      openId={routeId}
      onOpen={openMovementRoute}
      onClose={closeMovementRoute}
      onChanged={onModuleChanged}
      onMessage={notify}
      onError={fail}
    />;
  } else if (view === 'boutique') {
    // #/boutique/<tab>?sale=…: the tab is the second segment, the open record
    // is in the query, so Back closes it and refresh keeps it.
    content = <Boutique
      user={user}
      fetchJson={fetchJson}
      upload={upload}
      onMessage={notify}
      onError={fail}
      onChanged={onModuleChanged}
      tab={routeId || 'overview'}
      query={route.query}
      onNavigate={boutiqueNavigate}
    />;
  } else if (view === 'farming') {
    content = <Farming
      user={user}
      fetchJson={fetchJson}
      onMessage={notify}
      onError={fail}
      onChanged={onModuleChanged}
      tab={routeId || 'today'}
      onNavigate={farmingNavigate}
    />;
  }

  return <AppShell
    user={user}
    brandLinks={brandLinks}
    navLabel={t('app.mainNavigation')}
    nav={navItems}
    bottomNav={bottomNav}
    activeId={view}
    onNavigate={go}
    eyebrow={t('app.name')}
    title={pageTitle}
    badge={approvalCount}
    onBadge={() => go('dashboard')}
    online={online}
    refreshing={refreshing}
    onRefresh={loadData}
    onLogout={onLogout}
    notices={notices}
    onOpenNotice={openNotice}
    onMarkAllNotices={markAllNotices}
    fetchJson={fetchJson}
    ticker={isManager ? <PlanTicker user={user} fetchJson={fetchJson} reloadKey={summary} onOpenPlan={openPlanRoute} /> : null}
    onChangePassword={() => changeOwnPassword().catch((changeError) => fail(changeError.message))}
    accountLines={[
      roleName(user.role, t),
      ...(user.coversAllSectors
        ? [`${t('app.businessOperation')}: ${t('user.allOperations')}`]
        : operationsOf(user).length ? [`${t('app.businessOperation')}: ${operationsOf(user).map(sectorName).join(', ')}`] : [])
    ]}
  >
    <Banners message={message} error={error} onDismissMessage={clearMessage} onDismissError={clearError} />
    {issues.managers && loadState === 'ready' && <p className="notice-banner" role="status">{t('msg.managersUnavailable')}</p>}
    <ErrorBoundary resetKey={view}>
      <Suspense fallback={<ViewLoading />}>{content}</Suspense>
    </ErrorBoundary>
  </AppShell>;
}

// Available before sign-in as well as after, because someone who reads no
// English has to be able to change it before they can read the login form.
// On the sign-in screens the language is four large buttons, each in its own
// language, rather than a small dropdown labelled in English: somebody who
// reads only Kinyarwanda has to be able to find their language before they can
// read anything else, and a button with "Kinyarwanda" on it needs no reading of
// the word "Language" first. Inside the app the dropdown stays, in the sidebar.
function LanguagePicker({ language, setLanguage, label, buttons = false }) {
  if (buttons) {
    return <div className="language-buttons" role="radiogroup" aria-label={label}>
      {LANGUAGES.map((option) => <button key={option.code} type="button" role="radio" lang={option.code}
        aria-checked={language === option.code}
        className={language === option.code ? 'language-button active' : 'language-button'}
        onClick={() => setLanguage(option.code)}>{option.nativeName}</button>)}
    </div>;
  }
  return <label className="language-picker">
    <span>{label}</span>
    <select value={language} onChange={(event) => setLanguage(event.target.value)}>
      {LANGUAGES.map((option) => <option key={option.code} value={option.code}>{option.nativeName}</option>)}
    </select>
  </label>;
}

// What fills the page while a lazily-loaded module is on its way. It reuses
// `app.loading` -- "Getting your work…" -- so no new string is needed in any
// of the four languages, and `role="status"` means a screen reader is told
// the page is working rather than left on a page that has gone blank.
function ViewLoading() {
  const t = useT();
  return <div className="view-loading" role="status">{t('app.loading')}</div>;
}

function LoadIssue({ onRetry }) {
  const t = useT();
  return <div className="empty-state load-issue" role="alert">
    <strong>{t('app.sectionLoadFailed')}</strong>
    <button className="secondary-btn" type="button" onClick={onRetry}>{t('action.retry')}</button>
  </div>;
}

// Rows that open something are reachable from the keyboard as well as by click.
function rowActivation(onActivate) {
  return {
    tabIndex: 0,
    role: 'button',
    onClick: onActivate,
    onKeyDown: (event) => {
      if (event.target !== event.currentTarget) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onActivate();
      }
    }
  };
}

// A temporary password that is easy to read aloud or copy off a phone: four
// capitals and four digits, without the look-alikes I/O and 0/1. Drawn from the
// browser's secure random source, never Math.random.
const PASSWORD_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const PASSWORD_DIGITS = '23456789';
function temporaryPassword() {
  const random = crypto.getRandomValues(new Uint32Array(8));
  const pick = (alphabet, n) => alphabet[n % alphabet.length];
  const letters = [...random.slice(0, 4)].map((n) => pick(PASSWORD_LETTERS, n)).join('');
  const digits = [...random.slice(4)].map((n) => pick(PASSWORD_DIGITS, n)).join('');
  return `${letters}-${digits}`;
}

function UserTable({ users, currentUserId, busy, language, onChangeSector, onResetPassword, onSetStatus, onDelete, empty }) {
  const t = useT();
  return users.length ? <div className="table-wrap"><table className="card-table"><thead><tr><th>{t('field.name')}</th><th>{t('field.username')}</th><th>{t('field.role')}</th><th>{t('user.access')}</th><th>{t('field.workingArea')}</th><th className="card-optional">{t('field.projects')}</th><th className="card-optional">{t('field.team')}</th><th className="card-optional">{t('field.added')}</th><th className="card-optional">{t('field.password')}</th><th>{t('field.action')}</th></tr></thead><tbody>
    {users.map((account) => {
      const isDirector = account.role === 'super-admin';
      // Director and General Manager both oversee every operation by role.
      const seesAll = isDirector || account.role === 'general-manager';
      const isSelf = account.id === currentUserId;
      return <tr key={account.id}>
        <td className="card-title-cell"><strong>{account.name}</strong><small>#{account.id}</small></td>
        <td data-label={t('field.username')}>{account.username}</td>
        <td data-label={t('field.role')}><span className={isDirector ? 'role-badge role-admin' : 'role-badge'}>{t(`role.${account.role}`)}</span></td>
        <td data-label={t('user.access')}>{account.status === 'suspended'
          ? <span className="status-badge tone-stopped">{t('user.suspended')}</span>
          : <span className="status-badge tone-done">{t('user.active')}</span>}</td>
        {/* "Their manager" used to be a column here; who a team member reports
            to is chosen when they are added, and the register no longer
            repeats it on every row. A manager may run several operations, so
            theirs are ticked; a team member sits in exactly one. */}
        <td data-label={t('field.workingArea')}>{seesAll ? <span className="muted-cell">{t('user.allOperations')}</span>
          : account.role === 'manager' ? <OperationChecks
            label={`${t('field.workingArea')}: ${account.name}`}
            allLabel={t('user.allOperations')}
            disabled={busy}
            selected={account.coversAllSectors ? [ALL_OPERATIONS] : operationsOf(account)}
            language={language}
            onChange={(chosen) => onChangeSector(account, chosen)}
          />
          : <select aria-label={`${t('field.workingArea')}: ${account.name}`} disabled={busy} value={account.coversAllSectors ? ALL_OPERATIONS : (account.sector || '')} onChange={(event) => onChangeSector(account, event.target.value)}>
            {!account.sector && !account.coversAllSectors && <option value="">{t('user.notAssigned')}</option>}
            {sectors.map((sector) => <option key={sector.id} value={sector.id}>{sectorName(sector.id)}</option>)}
          </select>}</td>
        <td className="card-optional" data-label={t('field.projects')}>{account.assignedProjects}</td>
        <td className="card-optional" data-label={t('field.team')}>{account.teamSize || <span className="muted-cell">&mdash;</span>}</td>
        <td className="card-optional" data-label={t('field.added')}>{account.createdAt ? formatShortDate(account.createdAt) : <span className="muted-cell">&mdash;</span>}</td>
        {/* Only ever a date. The stored value is a bcrypt hash, so there is no
            password here for anyone, the Director included, to read. */}
        <td className="card-optional" data-label={t('field.password')}>{account.mustChangePassword
          ? <span className="muted-cell">{t('user.passwordTemporary')}</span>
          : account.passwordChangedAt ? <span className="muted-cell">{t('user.passwordReset')} {formatShortDate(account.passwordChangedAt)}</span> : <span className="muted-cell">{t('user.passwordOriginal')}</span>}</td>
        {/* Your own password is changed from the account menu, which asks for
            the current one; the Director's account cannot be suspended. */}
        <td className="card-actions">{isSelf
          ? <span className="muted-cell">{t('user.thisIsYou')}</span>
          : <>
            <button className="text-btn" disabled={busy} onClick={() => onResetPassword(account)} type="button">{t('action.forgotPassword')}</button>
            {/* Two steps, in order: Suspend first (one press, undone by
                Recover); a suspended account then offers Recover or Delete
                permanently. An active account is never one press from gone. */}
            {!isDirector && (account.status === 'suspended'
              ? <>
                <button className="secondary-btn" disabled={busy} onClick={() => onSetStatus(account, 'active')} type="button">{t('action.recover')}</button>
                <button className="danger-btn outlined" disabled={busy} onClick={() => onDelete(account)} type="button">{t('action.deletePermanently')}</button>
              </>
              : <button className="danger-btn outlined" disabled={busy} onClick={() => onSetStatus(account, 'suspended')} type="button">{t('action.suspend')}</button>)}
          </>}</td>
      </tr>;
    })}
  </tbody></table></div> : <EmptyState>{empty}</EmptyState>;
}

function Metric({ label, value }) { return <div className="metric-card"><span>{label}</span><strong>{value}</strong></div>; }

function Panel({ title, subtitle, action, onAction, children }) { return <section className="panel"><div className="panel-header"><div><h2>{title}</h2>{subtitle && <span>{subtitle}</span>}</div>{action && <button className="text-btn" onClick={onAction} type="button">{action} &rarr;</button>}</div>{children}</section>; }
// The empty-state message on its own. It used to add "There is no data to
// display yet." under every one, which contradicted "No activities match the
// current filters" when there were activities, just not these.
function EmptyState({ children }) { return <div className="empty-state"><strong>{children}</strong></div>; }

// Where an activity is, in the same words as its journey on the record screen.
// A USD amount written in Rwandan and Congolese francs, for the readers who
// think in those. `rates` is either a record's own frozen rate or today's.
function localPair(amount, rates) {
  if (!rates?.rwfPerUsd || !rates?.cdfPerUsd) return null;
  return `${formatLocal(Number(amount || 0) * rates.rwfPerUsd, 'RWF')} · ${formatLocal(Number(amount || 0) * rates.cdfPerUsd, 'CDF')}`;
}

// The rate an activity was created at, kept on the row as its equivalents.
function ratesOf(activity) {
  if (!(activity.requestedBudget > 0) || !activity.requestedEquivalent) return null;
  return {
    rwfPerUsd: activity.requestedEquivalent.rwf / activity.requestedBudget,
    cdfPerUsd: activity.requestedEquivalent.cdf / activity.requestedBudget
  };
}

function StageBadge({ activity }) {
  const t = useT();
  const journey = activityJourney(activity);
  return <span className={`status-badge ${journeyTone(journey)}`}>{journeyLabel(journey, t)}</span>;
}

// Delete and the manager picker are the Director's; the API refuses anyone else,
// so a manager is no longer shown controls that could only ever fail.
function ProjectTable({ projects, managers, isDirector, busy, onShowActivities, onAssign, onEdit, onDelete, onOpenWorkspace, onDownload = null, archiving = null, empty }) {
  const t = useT();
  return projects.length ? <div className="table-wrap"><table className="card-table"><thead><tr><th>{t('field.project')}</th><th>{t('app.businessOperation')}</th><th>{t('field.location')}</th><th>{t('field.organizationOwner')}</th><th>{t('field.manager')}</th><th>{t('field.status')}</th><th>{t('table.progress')}</th><th>{t('money.approved')} (USD)</th><th>{t('money.spent')} (USD)</th><th>{t('table.actions')}</th></tr></thead><tbody>
    {projects.map((project) => {
      // A project is managed by someone who works its own operation.
      const managerOptions = managers.filter((manager) => worksIn(manager, project.sector) || manager.id === project.managerId);
      return <tr key={project.id}>
        <td className="card-title-cell"><strong>{project.name}</strong><small>{sectorName(project.sector)} · {project.location}</small>
          {/* Project 5: the door into the boutique sits by the name, where it is
              seen, rather than in the actions column off to the right. */}
          {project.workspace === 'boutique' && <div><button className="primary-btn" type="button" onClick={() => onOpenWorkspace(project)}>{t('btq.openBoutique')}</button></div>}</td>
        <td className="card-optional" data-label={t('app.businessOperation')}>{sectorName(project.sector)}</td>
        <td className="card-optional" data-label={t('field.location')}>{project.location}</td>
        <td className="card-optional" data-label={t('field.organizationOwner')}>{project.owner}</td>
        <td data-label={t('field.manager')}>{isDirector
          ? <select aria-label={`${t('field.manager')}: ${project.name}`} disabled={busy} value={project.managerId || ''} onChange={(event) => onAssign(project.id, event.target.value)}><option value="">{t('table.unassigned')}</option>{managerOptions.map((manager) => <option key={manager.id} value={manager.id}>{manager.name}</option>)}</select>
          : (project.managerName || <span className="muted-cell">{t('table.unassigned')}</span>)}</td>
        {/* Toned by meaning: "Delayed" used to be drawn in the same green as "On Track". */}
        <td data-label={t('field.status')}><span className={`status-badge ${project.status === 'Delayed' ? 'tone-stopped' : project.status === 'In Review' ? 'tone-waiting' : 'tone-done'}`}>{t(`status.${project.status}`)}</span></td>
        <td data-label={t('table.progress')}>{fill(t('projects.doneOf'), { done: project.completedCount, total: project.activityCount })}</td>
        <td data-label={`${t('money.approved')} (USD)`}>{formatUsd(project.approvedUsd)}</td>
        <td data-label={`${t('money.spent')} (USD)`}>{formatUsd(project.spentUsd)}</td>
        <td className="card-actions">
          {/* Project 5: the boutique opens into its own workspace, and is the
              anchor of everything recorded there, so it cannot be deleted
              (the API refuses too). */}
          <button className="text-btn" type="button" onClick={() => onShowActivities(project.id)}>{t('nav.activities')}</button>
          {/* One file with everything about the project, for the Director. A
              project with many photos takes a while, so the button says so. */}
          {onDownload && <button className="text-btn" disabled={Boolean(archiving)} onClick={() => onDownload(project)} type="button">
            {archiving === project.id ? t('projects.downloading') : t('projects.downloadAll')}</button>}
          {isDirector && <button className="text-btn" disabled={busy} onClick={() => onEdit(project)} type="button">{t('action.edit')}</button>}
          {isDirector && !project.workspace && <button className="danger-btn" disabled={busy} onClick={() => onDelete(project)} type="button">{t('action.delete')}</button>}
        </td>
      </tr>;
    })}
  </tbody></table></div> : <EmptyState>{empty}</EmptyState>;
}

// `own` is a team member's list of their own work: the "Assigned to" column
// would name them on every row, so it says when each is due instead.
function ActivityTable({ activities, isDirector, own = false, openId, onOpen, empty }) {
  const t = useT();
  return activities.length ? <div className="table-wrap"><table className="card-table"><thead><tr>
    <th>{t('table.activity')}</th><th>{t('table.category')}</th><th>{t('field.activityDate')}</th><th>{t('activities.originalBudget')}</th><th>{t('approval.approved')}</th><th>{t('activities.adjustment')}</th><th>{t('table.status')}</th><th>{t('field.evidence')}</th><th>{t('people.requestedBy')}</th><th>{own ? t('table.deadline') : t('people.assignedTo')}</th><th>{t('table.actions')}</th>
  </tr></thead><tbody>
    {activities.map((activity) => {
      // Work still with the project manager's check already says so in its badge;
      // "Sent for final check" under it would contradict it.
      const withManager = activity.completionCheckerId && !activity.managerCheckedAt;
      const awaiting = activity.status === 'Pending Approval' || (activity.completionSubmittedAt && activity.status !== 'Completed' && !withManager);
      const due = deadlineNote(activity, displayLanguage());
      return <tr key={activity.id} className={activity.id === openId ? 'row-selected' : undefined}>
        <td className="card-title-cell"><strong>{activity.activity}</strong><small>{activity.description || t('review.noDescription')}</small></td>
        <td className="card-optional" data-label={t('table.category')}>{categoryLabel(activity.category, t)}</td>
        <td className="card-optional" data-label={t('field.activityDate')}>{activity.scheduledFor ? formatDate(activity.scheduledFor) : <span className="muted-cell">&mdash;</span>}</td>
        {/* Work the Director handed out was never asked for, so it has no
            original figure and no "adjustment" -- showing $0.00 then the whole
            budget as a red increase read as an overspend. */}
        <td className="card-optional" data-label={t('activities.originalBudget')}>{Number(activity.requestedBudget) ? formatUsd(activity.requestedBudget) : <span className="muted-cell">&mdash;</span>}</td>
        {/* In the local currencies as well, at the rate the record carries. */}
        <td data-label={t('approval.approved')}>{activity.approvedBudget === null
          ? <span className="muted-cell">{fill(t('activities.askedForAmount'), { amount: formatUsd(activity.requestedBudget) })}</span>
          : <>{formatUsd(activity.approvedBudget)}<small>{localPair(activity.approvedBudget, ratesOf(activity))}</small></>}</td>
        <td data-label={t('activities.adjustment')} className={activity.budgetAdjustment && Number(activity.requestedBudget) ? 'card-optional over-budget' : 'card-optional'}>
          {activity.budgetAdjustment && Number(activity.requestedBudget) ? `${activity.budgetAdjustment > 0 ? '+' : ''}${formatUsd(activity.budgetAdjustment)}` : <span className="muted-cell">&mdash;</span>}
        </td>
        {/* A pending record always names the person it is pending on, so the
            register never presents "Pending" as if anyone could act on it. */}
        <td data-label={t('table.status')}><StageBadge activity={activity} />
          {activity.approvalRequired && activity.approvalStatus === 'pending' && !['Draft', 'Cancelled', 'On Hold'].includes(activity.status)
            ? <small className="awaiting-flag">{t('approval.waitingFor')} {approverName(activity, sectorName, t)}</small>
            : awaiting && <small className="awaiting-flag">{t('activities.completionSubmitted')}</small>}</td>
        <td className="card-optional" data-label={t('field.evidence')}>{activity.evidenceCount ? `${activity.evidenceCount} × ${t('field.file')}` : <span className="muted-cell">{t('table.none')}</span>}</td>
        <td className="card-optional" data-label={t('people.requestedBy')}>{activity.createdByName || <span className="muted-cell">&mdash;</span>}</td>
        {/* Who the work sits with, and how its deadline stands. An overdue
            record is flagged here, not only inside the review screen. */}
        {own
          ? <td data-label={t('table.deadline')}>{activity.deadline
            ? <><strong>{formatDate(activity.deadline)}</strong>{due && due.tone !== 'ok' && <small className={`deadline-flag deadline-${due.tone}`}>{due.text}</small>}</>
            : <span className="muted-cell">&mdash;</span>}</td>
          : <td data-label={t('people.assignedTo')}>{activity.assignedToName
          ? <><strong>{activity.assignedToName}</strong>{activity.deadline && <small className={due && due.tone !== 'ok' ? `deadline-flag deadline-${due.tone}` : undefined}>
            {formatDate(activity.deadline)}{due && due.tone !== 'ok' ? ` · ${due.text}` : ''}
          </small>}</>
          : <span className="muted-cell">{t('table.unassigned')}</span>}</td>}
        <td className="card-actions">
          <button className="text-btn" onClick={() => onOpen(activity.id)} type="button">{isDirector ? t('approval.review') : t('action.open')}</button>
        </td>
      </tr>;
    })}
  </tbody></table></div> : <EmptyState>{empty}</EmptyState>;
}

function Field({ label, wide, children }) { return <label className={wide ? 'form-field form-field-wide' : 'form-field'}><span>{label}</span>{children}</label>; }

function AccountForm({ form, setForm, managers, generalManagers = [], busy, language, onSubmit }) {
  const t = useT();
  // A team member reports to a manager of their operation; a manager may report
  // to a General Manager (or to nobody -- the Director); a General Manager
  // reports to the Director, which needs no choice.
  const showsManager = form.role === 'staff';
  const isManager = form.role === 'manager';
  const isGeneral = form.role === 'general-manager';
  const managerOptions = managers.filter((manager) => worksIn(manager, form.sector));
  // Nothing ticked yet is not an account the API can create.
  const missingOperations = isManager && !(form.sectors || []).length;
  return <form className="form-panel" id="account-form" onSubmit={onSubmit}>
    <div className="panel-header"><div><h2>{t('form.addUser')}</h2><span>{t('form.addUserBlurbHash')}</span></div></div>
    <div className="form-grid">
      <Field label={t('field.name')}><input required maxLength="150" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
      <Field label={t('field.username')}><input required maxLength="100" autoComplete="off" autoCapitalize="none" spellCheck="false" value={form.username} onChange={(event) => setForm({ ...form, username: event.target.value })} /></Field>
      <Field label={t('field.password')}><PasswordInput required minLength={MINIMUM_PASSWORD_LENGTH} autoComplete="new-password" aria-describedby="account-password-hint" value={form.password} onChange={(event) => setForm({ ...form, password: event.target.value })} /><small id="account-password-hint" className="field-hint">{t('form.temporaryPasswordHint')}</small></Field>
      <Field label={t('field.role')}><select required value={form.role} onChange={(event) => setForm({ ...form, role: event.target.value, managerId: '' })}><option value="general-manager">{t('role.general-manager')}</option><option value="manager">{t('role.manager')}</option><option value="staff">{t('role.staff')}</option></select></Field>
      {/* A manager may run several operations at once -- Mining and Agriculture,
          say -- or every one of them; a team member always sits in exactly one,
          so they keep the single choice. A <div>, not a <label>: a group of
          checkboxes inside one label would all answer to a click on its text. */}
      {isGeneral
        ? <Field label={t('field.workingArea')}><input readOnly tabIndex={-1} value={t('user.allOperations')} /></Field>
        : isManager
        ? <div className="form-field">
          <span>{t('field.workingArea')}</span>
          <OperationChecks
            label={t('field.workingArea')}
            allLabel={t('user.allOperations')}
            keepOne={false}
            disabled={busy}
            selected={form.sectors || []}
            language={language}
            onChange={(chosen) => setForm({ ...form, sectors: chosen })}
          />
          <small className="field-hint">{t('form.managerOperationsHint')}</small>
        </div>
        : <Field label={t('field.workingArea')}><select required value={form.sector || ''} onChange={(event) => setForm({ ...form, sector: event.target.value, managerId: '' })}><option value="">{t('form.selectOperation')}</option>{sectors.map((sector) => <option key={sector.id} value={sector.id}>{sectorName(sector.id)}</option>)}</select></Field>}
      {isManager && generalManagers.length > 0 && <Field label={t('field.reportsTo')}><select value={form.managerId || ''} onChange={(event) => setForm({ ...form, managerId: event.target.value })}><option value="">{t('org.reportsToDirector')}</option>{generalManagers.map((general) => <option key={general.id} value={general.id}>{general.name}</option>)}</select></Field>}
      {showsManager && <Field label={t('field.reportsTo')}><select value={form.managerId || ''} onChange={(event) => setForm({ ...form, managerId: event.target.value })} disabled={!form.sector}><option value="">{t('form.noManagerYet')}</option>{managerOptions.map((manager) => <option key={manager.id} value={manager.id}>{manager.name}</option>)}</select></Field>}
    </div>
    <div className="form-submit-bar"><button className="primary-btn" type="submit" disabled={busy || missingOperations}>{isGeneral ? t('form.addGeneralManager') : form.role === 'manager' ? t('form.addManager') : t('form.addTeamMember')}</button></div>
  </form>;
}

function ProjectForm({ form, setForm, managers, busy, editing = null, onCancel, onSubmit }) {
  const t = useT();
  // The work package's current manager stays in the list even if they no
  // longer cover its operation, so opening the form does not silently drop them.
  const managerOptions = managers.filter((manager) => worksIn(manager, form.sector)
    || (editing && String(manager.id) === String(editing.managerId)));
  // Work filed under it belongs to its operation, so the operation is fixed
  // once there is any (the API refuses the move as well).
  const sectorLocked = Boolean(editing && editing.activityCount > 0);
  return <form className="form-panel" id="project-form" onSubmit={onSubmit}>
    <div className="panel-header"><div>
      <h2>{editing ? t('form.editProject') : t('form.addProject')}</h2>
      <span>{editing ? t('form.editProjectBlurb') : t('form.addProjectBlurb')}</span>
    </div></div>
    <div className="form-grid">
      <Field label={t('field.name')}><input required maxLength="200" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
      <Field label={t('app.businessOperation')}><select value={form.sector} disabled={sectorLocked} onChange={(event) => setForm({ ...form, sector: event.target.value, managerId: '' })}>{sectors.map((sector) => <option key={sector.id} value={sector.id}>{sectorName(sector.id)}</option>)}</select>
        {sectorLocked && <small className="field-hint">{t('projects.operationLocked')}</small>}</Field>
      <Field label={t('field.location')}><input required maxLength="200" value={form.location} onChange={(event) => setForm({ ...form, location: event.target.value })} /></Field>
      <Field label={t('field.organizationOwner')}><input required maxLength="200" value={form.owner} onChange={(event) => setForm({ ...form, owner: event.target.value })} /></Field>
      <Field label={t('field.status')}><select value={form.status} onChange={(event) => setForm({ ...form, status: event.target.value })}>{PROJECT_STATUSES.map((option) => <option key={option} value={option}>{t(`status.${option}`)}</option>)}</select></Field>
      <Field label={t('field.category')}><input required maxLength="100" value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value })} /></Field>
      <Field label={t('field.manager')}><select value={form.managerId} onChange={(event) => setForm({ ...form, managerId: event.target.value })}><option value="">{t('table.unassigned')}</option>{managerOptions.map((manager) => <option key={manager.id} value={manager.id}>{manager.name}</option>)}</select></Field>
    </div>
    <p className="field-hint">{t('projects.figuresAutomatic')}</p>
    <div className="form-submit-bar">
      {editing && <button className="text-btn" type="button" disabled={busy} onClick={onCancel}>{t('action.cancel')}</button>}
      <button className="primary-btn" type="submit" disabled={busy}>{editing ? t('action.saveCorrection') : t('form.addProject')}</button>
    </div>
  </form>;
}

// One form for both ways in. A manager fills it to raise work and the budget it
// needs, which the Director then decides; the Director fills it to hand work
// out, and the three fields at the end -- who carries it out, by when, and on
// what terms -- are theirs alone.
function ActivityForm({ form, setForm, projects, selectedProject, managers, isDirector, usd, rate, busy, onChooseProject, onSubmit, onCancel }) {
  const t = useT();
  // A manager only ever reads their own working area, so only the managers who
  // cover the chosen area can be handed the work. The API refuses the rest.
  // A manager covering every operation can take work in any of them, so they
  // belong in every list alongside that operation's own managers.
  const managerOptions = managers.filter((manager) => worksIn(manager, form.sector));
  // What is still missing, said plainly next to the button, rather than a
  // disabled button with no explanation.
  const missing = [
    !form.projectId && t('field.project'),
    !form.category.trim() && t('field.category'),
    !form.activity.trim() && t('field.activity'),
    !form.description.trim() && t('field.description'),
    !(Number(form.quantity) > 0) && t('field.quantity'),
    form.costUsd === '' && (isDirector ? t('form.budgetUsd') : t('form.requestedBudgetUsd')),
    isDirector && !form.assignedTo && t('field.carriedOutBy')
  ].filter(Boolean);

  return <form className="form-panel" id="activity-form" onSubmit={onSubmit}>
    <div className="panel-header"><div>
      <h2>{isDirector ? t('form.assignAnActivity') : t('form.raiseAnActivity')}</h2>
      <span>
        {selectedProject ? `${t('form.selectedProject')}: ${selectedProject.name} · ` : `${t('form.selectProjectFirst')} `}
        {isDirector ? t('form.goesToManager') : t('form.submittedToDirector')}
      </span>
    </div></div>
    {/* The four things every request needs first; where it belongs and the
        longer explanations follow. A manager with one project and one operation
        is never asked to choose them. */}
    <div className="form-grid activity-grid">
      <Field label={t('field.activity')} wide>
        <input required maxLength="200" placeholder={t('form.activityPlaceholder')} value={form.activity} onChange={(event) => setForm({ ...form, activity: event.target.value })} />
      </Field>
      {/* What the work is for. It was moved under "More details" and people
          missed it, so it is back among the first questions. */}
      {/* Required. Whoever the work is handed to opens this on their phone and
          reads the description and nothing else, so a record with only a title
          leaves them guessing -- and this was the field people were skipping. */}
      <Field label={t('field.description')} wide>
        <textarea required rows="2" placeholder={isDirector ? t('form.whatWorkInvolves') : t('form.whyWorkNeeded')} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} />
      </Field>
      <Field label={t('field.category')}>
        <select required value={form.categoryChoice} onChange={(event) => { const choice = event.target.value; setForm({ ...form, categoryChoice: choice, category: choice === OTHER_CATEGORY ? '' : choice }); }}>
          <option value="">{t('form.selectCategory')}</option>
          {categoriesForSector(form.sector).map((category) => <option key={category} value={category}>{categoryLabel(category, t)}</option>)}
          <option value={OTHER_CATEGORY}>{t('form.otherSpecify')}</option>
        </select>
      </Field>
      {form.categoryChoice === OTHER_CATEGORY && <Field label={t('field.specifyCategory')}>
        <input required maxLength="100" value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value })} />
      </Field>}
      <Field label={isDirector ? t('form.budgetUsd') : t('form.requestedBudgetUsd')}>
        <input required type="number" inputMode="decimal" min="0" step="0.01" placeholder={isDirector ? t('form.amountReleased') : t('form.amountNeeded')} value={form.costUsd} onChange={(event) => setForm({ ...form, costUsd: event.target.value })} />
        {/* At the Director's current reference rate, the same one the Movements
            module uses -- not a figure fixed in the code. */}
        {usd > 0 && <small className="field-hint">≈ RWF {formatNumber(round2(usd * rate.rwfPerUsd))} · CDF {formatNumber(round2(usd * rate.cdfPerUsd))}</small>}
      </Field>
      <Field label={t('field.quantity')}>
        <input required type="number" inputMode="decimal" min="0.01" step="0.01" value={form.quantity} onChange={(event) => setForm({ ...form, quantity: event.target.value })} />
      </Field>
      {/* When the manager will do the work -- the planting day, the meeting,
          the trip. The Director does not set this; they set the deadline
          below, and the manager schedules the work inside it. */}
      {!isDirector && <Field label={t('field.activityDate')}>
        <input type="date" value={form.scheduledFor} onChange={(event) => setForm({ ...form, scheduledFor: event.target.value })} />
      </Field>}
      {/* One question, not two: every project belongs to a business operation,
          so choosing the project sets the operation, the categories offered and
          the managers who can be given the work. The operation was a second
          dropdown that repeated the project's own answer. */}
      {projects.length !== 1 && <Field label={t('field.project')}>
        <select required value={form.projectId} onChange={(event) => onChooseProject(event.target.value)}>
          <option value="">{t('form.selectProject')}</option>
          {sectors.filter((sector) => projects.some((project) => project.sector === sector.id))
            .map((sector) => <optgroup key={sector.id} label={sectorName(sector.id)}>
              {projects.filter((project) => project.sector === sector.id)
                .map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </optgroup>)}
        </select>
        {selectedProject && <small className="field-hint">{fill(t('form.projectOperation'), { operation: sectorName(selectedProject.sector) })}</small>}
      </Field>}
      {isDirector && <>
        <Field label={t('field.carriedOutBy')}>
          <select required value={form.assignedTo} onChange={(event) => setForm({ ...form, assignedTo: event.target.value })} disabled={!managerOptions.length}>
            <option value="">{t('form.selectManager')}</option>
            {managerOptions.map((manager) => <option key={manager.id} value={manager.id}>{manager.name}</option>)}
          </select>
        </Field>
        <Field label={t('field.deadline')}>
          <input type="date" value={form.deadline} onChange={(event) => setForm({ ...form, deadline: event.target.value })} />
        </Field>
      </>}
    </div>
    <details className="form-more">
      <summary>{t('form.moreDetails')}</summary>
      <div className="form-grid">
        <Field label={isDirector ? t('form.materialsToBuy') : t('form.materialsRequested')} wide>
          <textarea rows="3" placeholder={t('form.onePerLine')} value={form.materials} onChange={(event) => setForm({ ...form, materials: event.target.value })} />
        </Field>
        {isDirector && <Field label={t('field.instructionsForManager')} wide>
          <textarea rows="3" value={form.instructions} onChange={(event) => setForm({ ...form, instructions: event.target.value })} />
        </Field>}
        <label className="check-field"><input type="checkbox" checked={form.signed} onChange={(event) => setForm({ ...form, signed: event.target.checked })} />{t('form.signed')}</label>
      </div>
    </details>
    {isDirector && !managerOptions.length && <p className="decision-hint">{t('form.noManagerCovers')}</p>}
    <div className="form-submit-bar">
      {missing.length > 0 && <p className="form-missing">{t('form.stillNeeded')}: {missing.join(', ')}</p>}
      {onCancel && <button className="secondary-btn" type="button" onClick={onCancel}>{t('action.cancel')}</button>}
      <button className="primary-btn" disabled={busy || missing.length > 0} type="submit">{isDirector ? t('action.assignActivity') : t('form.submitForReview')}</button>
    </div>
  </form>;
}

function ReportsSection({
  fetchJson, mode, range, report, busy, sectorLabel, operation, project, operationOptions, projectOptions,
  onOperationChange, onProjectChange, onModeChange, onRangeChange, onGenerate, onExport, onPrint, onClose
}) {
  const t = useT();
  const ready = mode !== 'custom' || (range.start && range.end && range.start <= range.end);
  // One operation to choose from is not a choice: a manager covers one area and
  // the picker would only ever show them their own.
  const canChooseOperation = (operationOptions || []).length > 1;

  return <section className="report-area report-print-area">
    <div className="panel-header">
      <div>
        <h2>{t('report.title')}</h2>
        <span>{t('report.blurb')}</span>
      </div>
      <div className="report-actions report-controls" role="group" aria-label={t('report.title')}>
        {REPORT_MODES.map(([id, key]) => <button
          key={id}
          className={mode === id ? 'primary-btn' : 'secondary-btn'}
          aria-pressed={mode === id}
          onClick={() => onModeChange(id)}
          type="button"
        >{t(key)}</button>)}
      </div>
    </div>

    <div className="report-picker report-controls">
      {/* WHAT the report covers, before WHEN. A report used to be every
          operation at once, so reading one business operation on its own meant
          exporting the lot and deleting rows in a spreadsheet. */}
      {canChooseOperation && <Field label={t('report.operation')}>
        <select value={operation} onChange={(event) => onOperationChange(event.target.value)}>
          <option value="All">{t('report.allOperations')}</option>
          {operationOptions.map((item) => <option key={item.id} value={item.id}>{sectorLabel(item.id)}</option>)}
        </select>
      </Field>}
      {(projectOptions || []).length > 0 && <Field label={t('report.project')}>
        <select value={project} onChange={(event) => onProjectChange(event.target.value)}>
          <option value="All">{t('report.allProjects')}</option>
          {projectOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>}
      {mode === 'weekly' && <Field label={t('report.anyDayInWeek')}>
        <input type="date" value={range.week} onChange={(event) => onRangeChange({ week: event.target.value })} />
      </Field>}
      {mode === 'monthly' && <Field label={t('report.month')}>
        <input type="month" value={range.month} onChange={(event) => onRangeChange({ month: event.target.value })} />
      </Field>}
      {mode === 'custom' && <>
        <Field label={t('report.startDate')}>
          <input type="date" value={range.start} onChange={(event) => onRangeChange({ start: event.target.value })} />
        </Field>
        <Field label={t('report.endDate')}>
          <input type="date" value={range.end} onChange={(event) => onRangeChange({ end: event.target.value })} />
        </Field>
      </>}
      <button className="primary-btn" type="button" disabled={busy || !ready} onClick={onGenerate}>
        {busy ? t('report.working') : t('action.generateReport')}
      </button>
      {mode === 'custom' && !ready && <span className="report-hint">{t('report.chooseValidRange')}</span>}
      {/* One press back to everything, so a narrowed report is never a trap. */}
      {(operation !== 'All' || project !== 'All') && <button className="text-btn" type="button" onClick={() => onOperationChange('All')}>{t('report.resetFilters')}</button>}
    </div>

    {report && <ReportBody
      report={report}
      busy={busy}
      sectorLabel={sectorLabel}
      onExport={onExport}
      onPrint={onPrint}
      onClose={onClose}
    />}

    {/* Work done by project and month by month, under the same operation and
        project filters (the API checks them as it checks the report). Shown
        whether or not a report has been generated: it needs no dates. */}
    {fetchJson && <div className="report-progress">
      <ProjectProgress fetchJson={fetchJson} query={progressQuery(operation, project)} />
      <MonthTrend fetchJson={fetchJson} query={progressQuery(operation, project)} />
    </div>}
  </section>;
}

// The operation and project filters as a query string, leaving out 'All'.
function progressQuery(operation, project) {
  const parts = [];
  if (operation && operation !== 'All') parts.push(`operation=${encodeURIComponent(operation)}`);
  if (project && project !== 'All') parts.push(`project=${encodeURIComponent(project)}`);
  return parts.join('&');
}

// THE REPORT ON SCREEN, in the order a report is read: what was done, then the
// money, then the day-by-day record, and the activity register last and only
// when there is one.
//
// WHAT THIS REPLACES. The screen read `activitySummary` first and, when the
// register was empty for the period, drew "No work in those dates. Nobody gave
// out or asked for work." and stopped -- throwing away `monthlyWork`, which it
// never rendered at all. So a Director who set four objectives and watched
// their manager record ten days against them was told on screen that nothing
// had happened, while the PDF export of the very same query printed all ten
// days. A month is worked through objectives now; the register is the older
// structure, and it no longer decides whether a report has anything in it.
//
// There are no names anywhere below. Who recorded a day, who asked for a budget
// change and who answered it are all in the record's own history screen; in a
// report they were a column of noise between the reader and the figures, and
// the people reading these reports already know who runs each operation.
function ReportBody({ report, busy, sectorLabel, onExport, onPrint, onClose }) {
  const t = useT();
  const work = report.monthlyWork || { summary: {}, money: {}, months: [], objectives: [], days: [] };
  const counts = report.activitySummary;
  const budget = report.budgetSummary;
  const hasActivities = counts.total > 0;
  // Empty only when BOTH registers are empty. This is the whole bug in one
  // condition: it used to read `counts.total === 0`.
  const empty = !hasActivities && !work.objectives.length && !work.days.length;
  // The register's money and the month's money are two different readings, and
  // the block only appears when one of them has something in it.
  const hasMoney = (work.months || []).length > 0 || hasActivities;
  // The operation and month are worth repeating on each line only when the
  // report covers more than one of them.
  const manyMonths = (work.months || []).length > 1;

  return <div className="report-result-body">
    <div className="report-meta">
      <div>
        <strong>{report.scope.sector ? sectorLabel(report.scope.sector) : t('report.allOperations')}
          {report.scope.projectName && <> &middot; {report.scope.projectName}</>}</strong>
        {/* The dates in the reader's own language. `period.label` is the
            server's English phrase ("Week of 7 September 2026"); it is what the
            exported file is headed with, but on screen these two dates say the
            same thing in the language the reader chose. */}
        <span>
          {formatDate(report.period.start)} {t('report.to')} {formatDate(report.period.end)}
          {' '}&middot; {t('report.generated')} {formatDateTime(report.generatedAt, displayLanguage())}
        </span>
      </div>
      <div className="report-actions report-controls">
        {onExport && <>
          <button className="secondary-btn" type="button" disabled={busy} onClick={() => onExport('pdf')}>{t('action.exportPdf')}</button>
          <button className="secondary-btn" type="button" disabled={busy} onClick={() => onExport('xlsx')}>{t('action.exportExcel')}</button>
        </>}
        {onPrint && <button className="secondary-btn" type="button" onClick={onPrint}>{t('action.print')}</button>}
        <button className="text-btn" type="button" onClick={onClose}>{t('action.close')}</button>
      </div>
    </div>

    {empty
      ? <div className="empty-state">
        <strong>{t('report.noneInPeriod')}</strong>
        <span>{t('report.nothingBetween')}</span>
      </div>
      : <>
        {/* ---- what was done ------------------------------------------- */}
        <h3 className="form-section-title">{t('report.whatWasDone')}</h3>
        {/* A project was asked for and this operation's month is not filed
            under it: say so. Reading "no monthly plan covers these dates" there
            would mean "nothing was agreed", which is a different thing. */}
        {work.monthsOutsideProject > 0 && <p className="field-hint">
          {fill(t('export.monthsNotInProject'), { count: work.monthsOutsideProject })}
        </p>}
        {work.objectives.length === 0
          ? <p className="field-hint">{t('report.noPlanForDates')}</p>
          : <>
            <div className="metric-grid metric-grid-4">
              {work.summary.percent !== null && <Metric label={t('report.howFar')} value={`${work.summary.percent}%`} />}
              <Metric label={t('report.commitments')} value={work.summary.objectives} />
              <Metric label={t('report.workedOn')} value={`${work.summary.objectivesWorked}/${work.summary.objectives}`} />
              <Metric label={t('report.daysWritten')} value={work.summary.records} />
            </div>

            {/* One card per commitment, in the manager's own words, with the
                bar the plan screen uses so the two read alike. An objective
                nobody touched is drawn too, saying so -- it used to be absent
                from the report altogether, which made "nothing recorded" and
                "no such commitment" look identical. */}
            <div className="objective-board report-objectives">
              {work.objectives.map((objective) => <div className="objective-card" key={objective.objectiveId}>
                <div className="objective-card-head">
                  <strong>{objective.title}</strong>
                  {objective.percent === null
                    ? <span className="objective-percent muted-cell">{t('plan.notCounted')}</span>
                    : <span className={`objective-percent${objective.complete ? ' is-done' : ''}`}>{objective.percent}%</span>}
                </div>
                {manyMonths && <small className="muted-cell">
                  {sectorLabel(objective.operation)} &middot; {objective.planMonth}
                </small>}
                {objective.supportsOperation && <span className="supports-badge">
                  {fill(t('plan.supportsBadge'), { operation: sectorLabel(objective.supportsOperation) })}
                </span>}
                {objective.percent !== null && <div className="objective-bar">
                  <span style={{ width: `${objective.percent}%` }} />
                </div>}
                <div className="objective-figures">
                  {/* What these dates added, which is the question a weekly
                      report asks, beside where the commitment now stands
                      overall, which is the question a monthly one asks. */}
                  <span>{objective.worked
                    ? fill(t('report.doneInDates'), { amount: `${objective.doneInPeriod} ${objective.unit}`.trim() })
                    : <em>{t('report.nothingInDates')}</em>}</span>
                  <span className="muted-cell">{objective.target === null
                    ? fill(t('report.doneInTotal'), { amount: `${objective.doneOverall} ${objective.unit}`.trim() })
                    : fill(t('plan.doneOfTarget'), {
                      done: objective.doneOverall, target: objective.target, unit: objective.unit
                    })}</span>
                  {objective.records > 0 && <span className="muted-cell">
                    {fill(t('report.daysCount'), { count: objective.records })}</span>}
                  {objective.evidence > 0 && <span className="muted-cell">
                    {fill(t('report.photosCount'), { count: objective.evidence })}</span>}
                  {objective.costInPeriod > 0 && <span className="muted-cell">
                    {fill(t('report.spentAmount'), { amount: formatUsd(objective.costInPeriod) })}</span>}
                </div>
              </div>)}
            </div>
          </>}

        {/* ---- the money -----------------------------------------------
            Only when there is a figure to show: a Money heading with nothing
            under it but the exchange rate wastes a reader's time. */}
        {hasMoney && <h3 className="form-section-title">{t('report.money')}</h3>}
        {work.months.length > 0 && <div className="budget-strip budget-strip-4">
          {/* The monthly plan's own money: the ceiling the Director set and
              what has gone out of it. A month with no ceiling says so --
              approved_budget = 0 means unlimited, not a budget of nothing. */}
          <div className="budget-block">
            <span>{t('report.monthBudget')}</span>
            <strong>{work.money.budget > 0 ? formatUsd(work.money.budget) : t('report.noCeiling')}</strong>
            {work.money.budget > 0 && <small className="money-equivalent">{localPair(work.money.budget, report.rate)}</small>}
          </div>
          <div className="budget-block">
            <span>{t('report.spentSoFar')}</span>
            <strong>{formatUsd(work.money.spent)}</strong>
            <small className="money-equivalent">{localPair(work.money.spent, report.rate)}</small>
          </div>
          {/* No remainder shown -- only an overspend, in words. */}
          {work.money.remaining !== null && work.money.remaining < 0 && <div className="budget-block budget-adjusted">
            <span>{t('report.overBudgetBy')}</span>
            <strong>{formatUsd(Math.abs(work.money.remaining))}</strong>
            <small className="money-equivalent">{localPair(Math.abs(work.money.remaining), report.rate)}</small>
          </div>}
          {/* Spending in months with no budget set is not taken from any
              budget, which is why Budget − Spent can differ from Left. */}
          {work.money.budget > 0 && work.money.spentWithoutBudget > 0 && <div className="budget-block">
            <span>{t('report.spentWithoutBudget')}</span>
            <strong>{formatUsd(work.money.spentWithoutBudget)}</strong>
            <small className="money-equivalent">{localPair(work.money.spentWithoutBudget, report.rate)}</small>
          </div>}
          {/* Only when the dates are narrower than the month: on a monthly
              report this is the figure beside it, printed twice. */}
          {work.money.costInPeriod > 0 && work.money.costInPeriod !== work.money.spent && <div className="budget-block">
            <span>{t('report.spentInDates')}</span>
            <strong>{formatUsd(work.money.costInPeriod)}</strong>
            <small className="money-equivalent">{localPair(work.money.costInPeriod, report.rate)}</small>
          </div>}
        </div>}
        {hasMoney && report.rate?.rwfPerUsd > 0 && <p className="field-hint">
          {t('money.todayRate')}: 1 USD = {formatLocal(report.rate.rwfPerUsd, 'RWF')} = {formatLocal(report.rate.cdfPerUsd, 'CDF')}
        </p>}

        {/* ---- the day-by-day record ----------------------------------- */}
        {work.days.length > 0 && <>
          <h3 className="form-section-title">{t('report.dayByDay')}</h3>
          <div className="table-wrap"><table className="card-table">
            {/* The columns and headers of the form the manager typed the day
                into (DAY_COLUMNS), so the report reads like the form. */}
            <thead><tr>
              {DAY_COLUMNS.map((column) => <th key={column}>{t(`day.${column}`)}</th>)}
            </tr></thead>
            <tbody>{work.days.map((day) => {
              const none = <span className="muted-cell">&mdash;</span>;
              const cell = {
                date: <td key="date" className="card-title-cell"><strong>{formatDate(day.date)}</strong>
                  {manyMonths && <small className="muted-cell">{sectorLabel(day.operation)}</small>}</td>,
                activity: <td key="activity" data-label={t('day.activity')}>{day.objective
                  || <span className="muted-cell">{t('report.notLinked')}</span>}</td>,
                // The manager's own sentence, whole and wrapped.
                description: <td key="description" data-label={t('day.description')} className="report-note-cell">{day.notes || none}</td>,
                quantity: <td key="quantity" data-label={t('day.quantity')}>{day.quantity} {day.unit}</td>,
                cost: <td key="cost" data-label={t('day.cost')}>{day.cost > 0 ? formatUsd(day.cost) : none}</td>,
                // The manager's own word, never the Director's decision.
                status: <td key="status" data-label={t('day.status')}>{day.workStatus || none}</td>,
                remarks: <td key="remarks" data-label={t('day.remarks')} className="report-note-cell">{day.remarks || none}</td>,
                photos: <td key="photos" data-label={t('day.photos')}>{day.evidenceCount || <span className="muted-cell">0</span>}</td>
              };
              return <tr key={day.id}>{DAY_COLUMNS.map((column) => cell[column])}</tr>;
            })}</tbody>
          </table></div>
        </>}

        {/* ---- the activity register, when there is one ---------------- */}
        {hasActivities && <>
          <h3 className="form-section-title">{t('report.activitiesInDates')}</h3>
          <h4 className="report-subheading">{t('report.activitySummary')}</h4>
          <div className="metric-grid metric-grid-6">
            <Metric label={t('report.totalActivities')} value={counts.total} />
            <Metric label={t('portal.completed')} value={counts.completed} />
            <Metric label={t('portal.inProgress')} value={counts.inProgress} />
            <Metric label={t('approval.pending')} value={counts.pending} />
            <Metric label={t('report.overdue')} value={counts.overdue} />
            <Metric label={t('status.Cancelled')} value={counts.cancelled} />
          </div>

          {/* The register's three budget figures, under their own heading so
              nobody adds them to the month's figures above: they are a
              different reading of the same money. */}
          <h4 className="report-subheading">{t('report.budgetSummary')}</h4>
          <div className="budget-strip budget-strip-4">
            <div className="budget-block">
              <span>{t('report.totalAssignedBudget')}</span>
              <strong>{formatUsd(budget.assigned)}</strong>
              <small className="money-equivalent">{localPair(budget.assigned, report.rate)}</small>
              <small>{t('report.assignedHint')}</small>
            </div>
            <div className={`budget-block${budget.revised !== budget.assigned ? ' budget-adjusted' : ''}`}>
              <span>{t('report.totalRevisedBudget')}</span>
              <strong>{formatUsd(budget.revised)}</strong>
              <small className="money-equivalent">{localPair(budget.revised, report.rate)}</small>
              <small>{budget.revised === budget.assigned
                ? t('report.unchangedOnReview')
                : fill(t('report.againstOriginal'), { change: `${budget.revised > budget.assigned ? '+' : ''}${formatUsd(budget.revised - budget.assigned)}` })}</small>
            </div>
            <div className="budget-block">
              <span>{t('report.totalActualSpending')}</span>
              <strong>{formatUsd(budget.spent)}</strong>
              <small className="money-equivalent">{localPair(budget.spent, report.rate)}</small>
              <small>{fill(t('report.utilisationHint'), { percent: budget.utilisation })}</small>
            </div>
            {budget.remaining < 0 && <div className="budget-block budget-adjusted">
              <span>{t('report.overBudgetBy')}</span>
              <strong>{formatUsd(Math.abs(budget.remaining))}</strong>
              <small className="money-equivalent">{localPair(Math.abs(budget.remaining), report.rate)}</small>
            </div>}
          </div>

          <h4 className="report-subheading">{t('report.activityDetails')}</h4>
          <div className="table-wrap scroll-hint"><table className="report-detail-table">
            <thead><tr>
              <th>{t('table.activity')}</th><th>{t('report.projectArea')}</th>
              <th>{t('activities.originalBudget')}</th><th>{t('report.revisedBudget')}</th><th>{t('report.actualSpending')}</th>
              <th>{t('table.status')}</th><th>{t('report.dateAssigned')}</th><th>{t('report.completionDate')}</th><th>{t('report.adminNotes')}</th>
            </tr></thead>
            <tbody>{report.activities.map((item) => <tr key={item.id}>
              <td><strong>{item.activity}</strong><small>{categoryLabel(item.category, t)}</small></td>
              <td>{item.projectName}<small className="muted-cell">{sectorLabel(item.sector)}</small></td>
              <td>{formatUsd(item.originalBudget)}</td>
              {/* An undecided budget is not a zero, and showing it as one would
                  read as the Director having released nothing. */}
              <td className={item.budgetAdjustment ? 'over-budget' : undefined}>
                {item.revisedBudget === null
                  ? <span className="muted-cell">{t('activities.notDecided')}</span>
                  : <>{formatUsd(item.revisedBudget)}
                    {item.budgetAdjustment ? <small>{item.budgetAdjustment > 0 ? '+' : ''}{formatUsd(item.budgetAdjustment)}</small> : null}</>}
              </td>
              <td>{formatUsd(item.actualSpending)}
                <small className={item.remainingBudget < 0 ? 'over-budget' : 'muted-cell'}>
                  {fill(t('report.left'), { amount: formatUsd(item.remainingBudget) })}
                </small></td>
              <td><span className={`status-badge ${statusTone(item.status)}`}>{t(`status.${item.status}`)}</span>
                {item.overdue && <small className="deadline-flag deadline-overdue">{t('report.overdue')}</small>}
                {/* Not who has it -- only whether anybody does, which is a gap
                    worth reporting. */}
                {!item.assigned && <small className="muted-cell">{t('report.nobodyGivenIt')}</small>}</td>
              <td>{item.dateAssigned ? formatDate(item.dateAssigned) : <span className="muted-cell">&mdash;</span>}</td>
              <td>{item.completionDate ? formatDate(item.completionDate) : <span className="muted-cell">&mdash;</span>}</td>
              <td className="report-note-cell"><ReportNotes item={item} /></td>
            </tr>)}</tbody>
          </table></div>
        </>}
      </>}
  </div>;
}

// Why a budget moved, which is the whole point of keeping the original figure
// beside the revised one: the Director's standing note, what they actually
// changed it to, and the request that asked for it. Without names -- the
// record's own history screen says who, and a report does not need to.
function ReportNotes({ item }) {
  const t = useT();
  // A revision out of nothing is the budget being set when the activity was
  // created, not a change to it. Listing it put "Not set → $500.00" on every
  // row in the report.
  const changes = item.budgetRevisions.filter((change) => change.from !== null);
  const hasAnything = item.adminNote || changes.length || item.budgetRequests.length;
  if (!hasAnything) return <span className="muted-cell">&mdash;</span>;

  return <div className="report-notes">
    {item.adminNote && <span className="admin-note">&ldquo;{item.adminNote}&rdquo;</span>}
    {changes.map((change, index) => <small key={`revision-${index}`}>
      {fill(t('report.changedFromTo'), {
        from: formatUsd(change.from),
        to: change.to === null ? t('report.notSet') : formatUsd(change.to)
      })}
      {/* The note is only added when it is not the Director's standing note
          shown above it, or the same sentence reads as two remarks. */}
      {change.note && change.note !== item.adminNote ? ` — ${change.note}` : ''}
    </small>)}
    {item.budgetRequests.map((request, index) => <small key={`request-${index}`}>
      {fill(t('report.askedFor'), { amount: formatUsd(request.requestedAmount) })}: {request.reason}
      {' '}({request.status === 'Pending' ? t('report.awaitingAnswer') : t(`budgetRequest.status.${request.status}`)})
      {request.decisionNote ? ` — ${request.decisionNote}` : ''}
    </small>)}
  </div>;
}

export default App;
