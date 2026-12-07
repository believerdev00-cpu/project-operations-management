import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BUSINESS_OPERATIONS, PRIMARY_OPERATIONS, isSupportOperation, operationName, worksIn } from '../shared/businessOperations.js';
import { OTHER_CATEGORY, categoriesForOperation } from '../shared/categories.js';
import { DAY_COLUMNS } from '../shared/dailyReport.js';
import { displayLanguage, fill, useI18n } from './i18n.js';
import { EvidenceList, EvidenceUpload, MIN_CORRECTION_NOTE, categoryLabel, trailActionLabel } from './ActivityReview.jsx';
import { weeksOfMonth } from '../shared/weeks.js';
import { isPlanProjectManager } from '../shared/planRoles.js';
import { MINING_AMOUNT_FIELDS, miningProfit } from '../shared/mining.js';
import { ActionIcon, DetailView, Fact, useBusy, useDialog } from './ui.jsx';
import { DATE_STYLE, dateLocale, formatDate, formatUsd, todayLocal, formatDateTime } from './format.js';
import { ExpensePanel } from './ExpensePanel.jsx';
import { FilePicker, activityJourney, formatLocal, journeyLabel, journeyTone, nextAction } from './journey.jsx';
import { objectiveState, objectiveStateTone, planName } from './Home.jsx';
import { BudgetCards } from './Progress.jsx';

// Monthly planning, allocation and month-end review.
//
// The Director plans a month per business operation, confirms the budget, and
// reviews how it went. The manager sees the month they were given and reports
// on it. Both read the same figures from the same endpoint, so the manager's
// dashboard and the Director's review can never disagree.
//
// Nothing here moves money. Confirming a plan records that an allocation was
// approved; the cash is handed over outside the platform. There is no transfer,
// wallet, transaction or gateway in this file, and the screen says so.


const PRIORITIES = ['High', 'Medium', 'Low'];
const UNIT_SUGGESTIONS = [
  'hectares', 'acres', 'square metres', 'kilograms', 'tonnes', 'bags', 'litres',
  'trips', 'chickens', 'animals', 'trees', 'plants', 'people', 'visits', 'days'
];

// A month starts empty: the Director names the operation and the manager, states
// the budget they are approving, and says what the month is for.
// A blank commitment line in the Director's plan form.
const emptyObjective = { title: '', targetQuantity: '', targetUnit: '', supportsOperation: '', deadline: '', plannedAmount: '' };

// The month as the Director types it.
//
// `objectives` is the month: the list agreed with the managers before anybody
// opened this screen. Everything else on here is optional detail -- the budget,
// the category, the covering manager -- and lives behind a fold, because a
// Director who has just come out of the meeting should be able to type what was
// agreed and leave.
const emptyPlan = {
  operation: '', managerId: '', projectId: '', approvedBudget: '', category: '', objective: '',
  targetQuantity: '', targetUnit: '', expectedOutput: '',
  objectives: [{ ...emptyObjective }]
};

// A day of the manager's work towards a planned activity.
const emptyWork = {
  activity: '', description: '', scheduledFor: '', assignedTo: '', budget: '',
  evidenceRequired: true, notes: ''
};

function monthEnd(month) {
  const [year, index] = String(month || '').split('-').map(Number);
  if (!year || !index) return undefined;
  // Day 0 of the next month is the last day of this one, and passing month index
  // 12 to the constructor rolls into January correctly.
  const last = new Date(year, index, 0).getDate();
  return `${month}-${String(last).padStart(2, '0')}`;
}

// The day a person has to turn up and do the work, written so it cannot be read
// as another day: "Sun 5 Apr" rather than 4/5/2098, which is April 5th in one
// country and May 4th in the next. The month is on the heading above it, so the
// year is left off.
function formatWorkDay(value, language) {
  if (!value) return '—';
  const [year, month, day] = String(value).slice(0, 10).split('-').map(Number);
  if (!year || !month || !day) return '—';
  return new Date(year, month - 1, day).toLocaleDateString(language, { weekday: 'short', day: 'numeric', month: 'short' });
}

function thisMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

// Today as the calendar sees it here. toISOString() converts to UTC first, so
// between midnight and 02:00 in Kigali it handed back yesterday's date.
function monthLabel(month, language) {
  const [year, index] = String(month).split('-').map(Number);
  if (!year || !index) return month;
  return new Date(year, index - 1, 1).toLocaleDateString(language, { month: 'long', year: 'numeric' });
}

const emptyActivity = {
  activity: '', category: '', description: '', approvedBudget: '',
  priority: 'Medium', deadline: '', adminNote: ''
};

export default function MonthlyPlans({
  user, fetchJson, upload, download = null, onOpenFile, managers, projects = [], people = [], rate = null, onStartWork, onOpenActivity,
  planId = null, onOpenPlan, onClosePlan, onChanged, onMessage, onError, startCreating = false
}) {
  const { language, t } = useI18n();
  const dialog = useDialog();
  const [busy, run] = useBusy();
  const isDirector = user.role === 'super-admin';

  const [month, setMonth] = useState(thisMonth);
  const [review, setReview] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // Every month this account has a plan in, so an empty month can point at the
  // one that is not empty rather than being a dead end.
  const [otherMonths, setOtherMonths] = useState([]);
  const [detail, setDetail] = useState(null);
  // Approved work in the plan's operation that no month has taken in yet --
  // asked of the server, not picked out of the newest page of the register.
  const [offPlan, setOffPlan] = useState([]);
  const [newPlan, setNewPlan] = useState(emptyPlan);
  // The create form is opened on purpose -- from its button, or from Home's
  // "Create monthly plan" -- instead of sitting open above every month the
  // Director came here to read.
  const [creating, setCreating] = useState(startCreating);
  useEffect(() => {
    if (!startCreating) return;
    setCreating(true);
    requestAnimationFrame(() => document.getElementById('create-plan')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }, [startCreating]);
  const [activityForm, setActivityForm] = useState(emptyActivity);
  // The day-by-day work the manager is assigning, keyed by the planned activity
  // it belongs to -- so two forms open at once cannot write into each other.
  const [workForms, setWorkForms] = useState({});
  // Each load is numbered, and only the newest may write. Stepping through the
  // month picker fires a request per month, and an older one answering last
  // used to put last month's figures under this month's heading.
  const latestLoad = useRef(0);
  const latestOpen = useRef(0);
  // The month a manager's plan has already been opened for, so closing it
  // stays closed instead of the auto-open immediately bringing it back.
  const autoOpenedFor = useRef(null);

  // The open plan lives in the address (#/monthly/12), so it survives a refresh
  // and the back button closes it.
  const openPlanId = planId ? Number(planId) : null;
  // Held in a ref so a parent passing a fresh function each render cannot turn
  // the plan loader into a new function -- and its effect into a refetch loop.
  const closePlanRef = useRef(onClosePlan);
  closePlanRef.current = onClosePlan;

  const load = useCallback(async () => {
    const request = ++latestLoad.current;
    try {
      // The month on screen, and -- for the empty case -- every month this
      // account has a plan in. A plan written for next month is invisible on a
      // screen that opens on this one, and "this month has not been planned
      // yet" reads as "you have nothing", which is how a manager ends up
      // believing the Director's plan never arrived. Asked for together so the
      // empty state can name the month that does have their work in it.
      const [result, mine] = await Promise.all([
        fetchJson(`/api/monthly-plans/review?month=${month}`),
        fetchJson('/api/monthly-plans').catch(() => [])
      ]);
      if (request !== latestLoad.current) return;
      setReview(result);
      setOtherMonths(Array.isArray(mine) ? mine : []);
      setLoadFailed(false);
    } catch (loadError) {
      if (request !== latestLoad.current) return;
      setLoadFailed(true);
      onError(loadError.message);
    }
  }, [fetchJson, month, onError]);

  useEffect(() => { load(); }, [load]);

  const loadPlan = useCallback(async (id) => {
    const request = ++latestOpen.current;
    try {
      const result = await fetchJson(`/api/monthly-plans/${id}`);
      if (request !== latestOpen.current) return;
      setDetail(result);
      if (isDirector && result.plan.status !== 'Closed') {
        fetchJson(`/api/activities?unplanned=1&sector=${encodeURIComponent(result.plan.operation)}&limit=200`)
          .then((items) => { if (request === latestOpen.current) setOffPlan(items); })
          .catch(() => { if (request === latestOpen.current) setOffPlan([]); });
      } else {
        setOffPlan([]);
      }
      // A link to a plan in another month moves the page to that month, so the
      // review above the plan is the one it belongs to.
      if (result.plan.month) {
        setMonth((current) => {
          if (current === result.plan.month) return current;
          autoOpenedFor.current = result.plan.month;
          return result.plan.month;
        });
      }
    } catch (openError) {
      if (request !== latestOpen.current) return;
      onError(openError.message);
      closePlanRef.current?.();
    }
  }, [fetchJson, onError, isDirector]);

  useEffect(() => {
    if (!openPlanId) {
      latestOpen.current += 1;
      setDetail(null);
      return;
    }
    loadPlan(openPlanId);
  }, [openPlanId, loadPlan]);

  // A manager with one plan this month has it opened straight away rather
  // than picking it out of a list of one -- once per month, and only for the
  // month the review actually belongs to. With several (a project may have
  // more than one plan in a month) they choose from the list instead, or the
  // first would open and the others would sit behind it unseen.
  useEffect(() => {
    if (isDirector || openPlanId || review?.operations?.length !== 1 || review.month !== month) return;
    if (autoOpenedFor.current === month) return;
    autoOpenedFor.current = month;
    onOpenPlan?.(review.operations[0].id);
  }, [isDirector, review, month, openPlanId, onOpenPlan]);

  const changeMonth = (next) => {
    if (!next) return;
    setMonth(next);
    // Everything on screen belonged to the old month; none of it may linger
    // under the new heading while the new month loads.
    setReview(null);
    setLoadFailed(false);
    if (openPlanId) onClosePlan?.();
  };

  const refresh = async () => {
    await load();
    if (openPlanId) await loadPlan(openPlanId);
    onChanged?.();
  };

  // The month nearest to the one on screen that this account actually has a
  // plan in. Months ahead are preferred over months behind at the same
  // distance: a manager looking at an empty September wants the October plan
  // they are about to work, not the August one they finished.
  const elsewhere = useMemo(() => {
    const distance = (value) => {
      const [year, index] = value.split('-').map(Number);
      const [nowYear, nowIndex] = month.split('-').map(Number);
      return (year * 12 + index) - (nowYear * 12 + nowIndex);
    };
    return otherMonths
      .filter((plan) => plan.month !== month)
      .sort((left, right) => {
        const a = distance(left.month);
        const b = distance(right.month);
        // Closest first; a tie between one month ahead and one behind goes ahead.
        return Math.abs(a) - Math.abs(b) || b - a;
      })[0] || null;
  }, [otherMonths, month]);

  // Every operation can be planned, whether or not it already has a plan this
  // month: a project may have as many plans in a month as the Director writes.
  // This list used to hold only the operations with no plan yet, so a project
  // disappeared from the form the moment its first plan was saved.
  const plannable = BUSINESS_OPERATIONS;

  // The choice follows what is actually on screen, or the form would display
  // one operation while submitting another.
  const chosenOperation = plannable.some((operation) => operation.id === newPlan.operation)
    ? newPlan.operation
    : (plannable[0]?.id || '');
  const managerOptions = useMemo(
    () => managers.filter((manager) => worksIn(manager, chosenOperation)),
    [managers, chosenOperation]
  );
  // The project the month is filed under. Its manager is the month's Project
  // Manager when nobody is named (shared/planRoles.js), and a month filed under
  // none cannot be worked at all -- so an operation's only project is chosen
  // for the Director rather than left blank.
  const projectOptions = useMemo(
    () => projects.filter((project) => project.sector === chosenOperation),
    [projects, chosenOperation]
  );
  const chosenProject = projectOptions.some((project) => project.id === newPlan.projectId)
    ? newPlan.projectId
    : (projectOptions.length === 1 ? projectOptions[0].id : '');

  // ---- actions, one at a time ------------------------------------------------

  const createPlan = (event) => {
    event.preventDefault();
    run(async () => {
      try {
        const plan = await fetchJson('/api/monthly-plans', {
          method: 'POST',
          body: JSON.stringify({
            operation: chosenOperation, month, managerId: newPlan.managerId || null,
            projectId: chosenProject || null,
            // The agreed list. Blank trailing rows are dropped by the server, so
            // the spare line the form always shows never blocks a save.
            objectives: (newPlan.objectives || [])
              .filter((row) => String(row?.title ?? '').trim() || String(row?.targetQuantity ?? '').trim())
              .map((row) => ({
                title: String(row.title ?? '').trim(),
                targetQuantity: row.targetQuantity === '' || row.targetQuantity === null
                  || row.targetQuantity === undefined ? null : Number(row.targetQuantity),
                targetUnit: String(row.targetUnit ?? '').trim(),
                supportsOperation: row.supportsOperation || null,
                // When it is due. Blank means the end of the month.
                deadline: row.deadline || null,
                // What it is expected to cost in USD; blank when it needs no money.
                plannedAmount: row.plannedAmount === '' || row.plannedAmount === null
                  || row.plannedAmount === undefined ? null : Number(row.plannedAmount)
              })),
            // The budget the Director approves for the month. Everything the
            // manager does afterwards has to fit inside it.
            approvedBudget: newPlan.approvedBudget === '' ? 0 : Number(newPlan.approvedBudget),
            category: newPlan.category === OTHER_CATEGORY ? '' : newPlan.category,
            objective: newPlan.objective,
            targetQuantity: newPlan.targetQuantity === '' ? null : Number(newPlan.targetQuantity),
            targetUnit: newPlan.targetUnit,
            expectedOutput: newPlan.expectedOutput
          })
        });
        onMessage(fill(t('msg.planCreated'), { operation: operationName(plan.operation, language), month: monthLabel(month, language) }));
        setNewPlan(emptyPlan);
        setCreating(false);
        await load();
        onChanged?.();
        onOpenPlan?.(plan.id);
      } catch (createError) { onError(createError.message); }
    });
  };

  // The manager assigns a day of work towards a planned activity. The server
  // holds it to the planned activity's remaining budget and to the plan's own
  // month, and answers with the whole month again -- so the figures on screen are
  // the ones the write landed against rather than a guess made here.
  const addWork = (activity, form) => {
    run(async () => {
      try {
        const result = await fetchJson(`/api/monthly-plans/${openPlanId}/activities/${encodeURIComponent(activity.id)}/work`, {
          method: 'POST',
          body: JSON.stringify({
            activity: form.activity,
            description: form.description,
            scheduledFor: form.scheduledFor,
            assignedTo: form.assignedTo || null,
            budget: form.budget === '' ? 0 : Number(form.budget),
            evidenceRequired: form.evidenceRequired,
            notes: form.notes
          })
        });
        setWorkForms((current) => ({ ...current, [activity.id]: emptyWork }));
        setDetail({ plan: result.plan, activities: result.activities, history: result.history, report: result.report });
        onMessage(fill(t('msg.workAssigned'), { activity: activity.activity }));
        await load();
        onChanged?.();
      } catch (workError) { onError(workError.message); }
    });
  };

  // The manager gets on with the work the Director planned, from the plan
  // itself. The record screen has always allowed this; the month did not show it,
  // so the only thing a manager could see to do with their own plan was hand a
  // day of it to somebody else.
  // Re-read the month after anything the workspace changed, so the figures on
  // the card and at the top of the page move with the work.
  const reloadMonth = useCallback(async () => {
    if (openPlanId) await loadPlan(openPlanId);
    await load();
    onChanged?.();
  }, [openPlanId, loadPlan, load, onChanged]);

  // ---- working the month ---------------------------------------------------
  //
  // Everything here answers with the whole month again, so the figures on screen
  // are the ones the write landed against rather than a guess made here.

  const startMonth = () => run(async () => {
    try {
      await fetchJson(`/api/monthly-plans/${openPlanId}/start`, { method: 'POST' });
      onMessage(t('plan.startedMessage'));
      await reloadMonth();
    } catch (startError) { onError(startError.message); }
  });

  const reportDay = (payload, proof) => run(async () => {
    try {
      const saved = await fetchJson(`/api/monthly-plans/${openPlanId}/reports`, {
        method: 'POST', body: JSON.stringify(payload)
      });
      // The day's proof is attached to the day it belongs to, not to the month
      // in general -- so it is uploaded once the day has an id.
      //
      // `day`, not `report`: the response also carries the month-end report
      // under `report`, and reading the id off that one crashed the save.
      // Checked rather than assumed, because the day itself is already written
      // by this point -- a surprise in the response must not read to the
      // manager as "your work was not saved".
      const dayId = saved.day?.id ?? null;
      const files = proof || [];
      if (files.length && !dayId) {
        onError(t('plan.proofNotAttached'));
      } else {
        for (const file of files) {
          const data = new FormData();
          data.append('kind', 'Photograph');
          data.append('files', file);
          await upload(`/api/monthly-plans/${openPlanId}/reports/${dayId}/evidence`, data);
        }
      }
      setDetail({ ...saved, plan: saved.plan });
      // Say what the update did, not merely that it saved. The manager has just
      // typed a figure and the useful answer is where that figure took the
      // objective -- "0.5 hectares added, 1.5 of 2 hectares, 75%" -- so they can
      // see it landed on the right commitment without going to look.
      const against = (saved.objectives || []).find((objective) => objective.id === payload.objectiveId);
      const progressLine = against && against.percent !== null
        ? fill(t('plan.daySavedProgress'), {
          added: payload.quantityDone, unit: against.targetUnit, title: against.title,
          done: against.quantityDone, target: against.targetQuantity, percent: against.percent
        })
        : t('plan.daySaved');
      onMessage(saved.plan.status === 'Completed' ? t('plan.targetReached') : progressLine);
      await reloadMonth();
      return true;
    } catch (dayError) { onError(dayError.message); return false; }
  });

  const removeDay = (report, reason) => run(async () => {
    try {
      await fetchJson(`/api/monthly-plans/${openPlanId}/reports/${report.id}`, {
        method: 'DELETE', body: JSON.stringify({ reason })
      });
      onMessage(t('plan.dayRemoved'));
      await reloadMonth();
      return true;
    } catch (removeError) { onError(removeError.message); return false; }
  });

  // The manager correcting their own latest day (PUT .../reports/:id), the
  // same correction Home offers.
  const correctDay = (report, changes) => run(async () => {
    try {
      await fetchJson(`/api/monthly-plans/${openPlanId}/reports/${report.id}`, {
        method: 'PUT', body: JSON.stringify(changes)
      });
      onMessage(t('msg.saved'));
      await reloadMonth();
      return true;
    } catch (correctError) { onError(correctError.message); return false; }
  });

  const uploadDayProof = (report, files) => run(async () => {
    try {
      const data = new FormData();
      data.append('kind', 'Photograph');
      for (const file of files) data.append('files', file);
      await upload(`/api/monthly-plans/${openPlanId}/reports/${report.id}/evidence`, data);
      onMessage(t('work.evidenceAdded'));
      await reloadMonth();
      return true;
    } catch (proofError) { onError(proofError.message); return false; }
  });

  const startPlannedWork = (activity) => {
    run(async () => {
      const moved = await onStartWork?.(activity);
      if (moved === false) return;
      if (openPlanId) await loadPlan(openPlanId);
      await load();
      onChanged?.();
    });
  };

  const addActivity = (event) => {
    event.preventDefault();
    const name = activityForm.activity;
    run(async () => {
      try {
        await fetchJson(`/api/monthly-plans/${openPlanId}/activities`, {
          method: 'POST',
          body: JSON.stringify({ ...activityForm, approvedBudget: Number(activityForm.approvedBudget || 0) })
        });
        setActivityForm(emptyActivity);
        onMessage(fill(t('msg.plannedActivityAdded'), { name }));
        await refresh();
      } catch (addError) { onError(addError.message); }
    });
  };

  const confirmPlan = (plan) => run(async () => {
    const confirmed = await dialog.confirm({
      title: t('monthly.confirmPlan'),
      message: `${t('monthly.confirmHint')} ${t('monthly.totalToGive')}: ${formatUsd(plan.approvedBudget)}`,
      confirmLabel: t('monthly.confirmPlan')
    });
    if (!confirmed) return;
    try {
      const saved = await fetchJson(`/api/monthly-plans/${plan.id}/confirm`, { method: 'POST' });
      onMessage(`${t('monthly.approvedAllocation')}: ${formatUsd(saved.approvedBudget)}. ${t('monthly.noMoneyNotice')}`);
      await refresh();
    } catch (confirmError) { onError(confirmError.message); }
  });

  const reopenPlan = (plan) => run(async () => {
    const reason = await dialog.prompt({
      title: t('monthly.reopen'),
      label: t('field.reason'),
      required: true,
      multiline: true,
      confirmLabel: t('monthly.reopen')
    });
    if (reason === null) return;
    try {
      await fetchJson(`/api/monthly-plans/${plan.id}/reopen`, { method: 'POST', body: JSON.stringify({ reason }) });
      onMessage(t('msg.monthReopened'));
      await refresh();
    } catch (reopenError) { onError(reopenError.message); }
  });

  // The manager cannot edit the Director's targets, but can say on the record
  // that one needs changing. The request lands in the plan's history and the
  // Director is told; nothing on the plan changes until the Director changes it.
  const requestChange = (plan) => run(async () => {
    const message = await dialog.prompt({
      title: t('plan.requestChange'),
      message: t('plan.requestChangePrompt'),
      label: t('plan.requestChangeLabel'),
      required: true,
      multiline: true,
      confirmLabel: t('plan.requestChange')
    });
    if (message === null) return;
    try {
      await fetchJson(`/api/monthly-plans/${plan.id}/change-request`, { method: 'POST', body: JSON.stringify({ message }) });
      onMessage(t('msg.changeRequested'));
      await refresh();
    } catch (requestError) { onError(requestError.message); }
  });

  const decideReport = (plan, status) => run(async () => {
    const returning = status === 'Returned';
    const note = await dialog.prompt({
      title: returning ? t('monthend.return') : t('monthend.accept'),
      label: t('monthend.reviewNote'),
      required: returning,
      multiline: true,
      danger: returning,
      confirmLabel: returning ? t('monthend.return') : t('monthend.accept')
    });
    if (note === null) return;
    try {
      await fetchJson(`/api/monthly-plans/${plan.id}/report`, { method: 'PATCH', body: JSON.stringify({ status, reviewNote: note }) });
      onMessage(returning ? t('msg.reportReturned') : t('msg.reportAccepted'));
      await refresh();
    } catch (decideError) { onError(decideError.message); }
  });

  // Section 4: an activity a manager raised is not part of the month's budget
  // until the Director deliberately attaches it here.
  const attachActivity = (plan, item) => run(async () => {
    const reason = await dialog.prompt({
      title: t('monthly.attachActivity'),
      message: item.activity,
      label: t('field.reason'),
      multiline: true,
      confirmLabel: t('monthly.attachActivity')
    });
    if (reason === null) return;
    try {
      const saved = await fetchJson(`/api/monthly-plans/${plan.id}/attach/${encodeURIComponent(item.id)}`, {
        method: 'POST', body: JSON.stringify({ reason })
      });
      onMessage(`${t('monthly.approvedAllocation')}: ${formatUsd(saved.approvedBudget)}`);
      await refresh();
    } catch (attachError) { onError(attachError.message); }
  });

  // Resolves true once filed, so the explanations typed survive a refusal.
  const submitReport = (plan, explanations) => run(async () => {
    try {
      await fetchJson(`/api/monthly-plans/${plan.id}/report`, { method: 'POST', body: JSON.stringify(explanations) });
      onMessage(t('msg.reportSubmitted'));
      await refresh();
      return true;
    } catch (submitError) {
      onError(submitError.message);
      return false;
    }
  });

  // Section 10: the Director changes who runs the month, or its notes. The API
  // hands the month's live activities to the new manager with it.
  const updatePlan = (plan, changes) => run(async () => {
    try {
      await fetchJson(`/api/monthly-plans/${plan.id}`, { method: 'PATCH', body: JSON.stringify(changes) });
      onMessage(t('msg.planUpdated'));
      await refresh();
    } catch (updateError) { onError(updateError.message); }
  });

  if (!review) {
    return loadFailed
      ? <div className="empty-state load-issue">
          <strong>{t('app.loadFailed')}</strong>
          <button className="secondary-btn" type="button" onClick={load}>{t('action.retry')}</button>
        </div>
      : <div className="loading-state"><span className="spinner" />{t('app.loading')}</div>;
  }

  return <>
    <section className="context-strip">
      <div>
        {/* "Monthly budget" above a manager's own plan read as if the page were
            about money; their page is the work. */}
        {isDirector && <span className="eyebrow">{t('monthly.eyebrow')}</span>}
        <h2>{isDirector ? t('monthly.title') : t('monthly.myPlan')}</h2>
        <p>{isDirector ? t('monthly.blurb') : t('monthly.myPlanBlurb')}</p>
      </div>
      <label className="form-field month-picker"><span>{t('monthly.month')}</span>
        <input type="month" value={month} onChange={(event) => changeMonth(event.target.value)} />
      </label>
    </section>

    {/* Stated on the screen itself, not only in the code: this is a record of
        an approved budget, not a payment. The Director's, who sets budgets; a
        manager's page keeps to the work. */}
    {isDirector && <p className="partner-notice">{t('monthly.noMoneyNotice')}</p>}

    {isDirector && <>
      {/* The month's money across every operation: the same three cards as
          one plan, and nothing else beside them. */}
      <BudgetCards approved={review.totals.approvedBudget} spent={review.totals.totalSpent}
        remaining={review.totals.remainingBalance} unbudgeted={review.totals.spentWithoutBudget} t={t} />
      <p className="field-hint">
        {t('review.completedActivities')}: <strong>{review.totals.completed}/{review.totals.activities}</strong>
        {review.totals.work ? <>{' · '}{t('monthly.workDone')}: <strong>{review.totals.workCompleted}/{review.totals.work}</strong></> : null}
      </p>

      {/* Section 9: every business operation for the month, side by side. */}
      <section className="panel">
        <div className="panel-header"><div>
          <h2>{t('review.monthly')}</h2>
          <span>{monthLabel(month, language)}</span>
        </div></div>
        {review.operations.length ? <div className="table-wrap"><table className="card-table">
          <thead><tr>
            <th>{t('app.businessOperation')}</th><th>{t('field.manager')}</th>
            <th>{t('monthly.approvedAllocation')}</th><th className="card-optional">{t('monthly.committed')}</th>
            <th>{t('monthly.totalSpent')}</th>
            <th>{t('review.completedActivities')}</th>
            <th className="card-optional">{t('monthly.workDone')}</th>
            <th className="card-optional">{t('review.expensesWithoutEvidence')}</th>
            <th className="card-optional">{t('review.missingEvidence')}</th>
            <th>{t('table.status')}</th><th>{t('table.actions')}</th>
          </tr></thead>
          <tbody>{review.operations.map((plan) => <tr key={plan.id} className={plan.id === openPlanId ? 'row-selected' : undefined}>
            <td className="card-title-cell"><strong>{operationName(plan.operation, language)}</strong>
              {planName(plan) && <><br /><small className="muted-cell">{planName(plan)}</small></>}</td>
            <td data-label={t('field.manager')}>{plan.managerName || <span className="muted-cell">{t('table.unassigned')}</span>}</td>
            <td data-label={t('monthly.approvedAllocation')}>{formatUsd(plan.approvedBudget)}</td>
            <td className="card-optional" data-label={t('monthly.committed')}>{formatUsd(plan.committedBudget)}</td>
            {/* Red only past a set investment; none set means no limit. */}
            <td data-label={t('monthly.totalSpent')} className={plan.approvedBudget > 0 && plan.remainingBalance < 0 ? 'over-budget' : undefined}>{formatUsd(plan.totalSpent)}</td>
            <td data-label={t('review.completedActivities')}>{plan.completedCount}/{plan.activityCount}</td>
            <td className="card-optional" data-label={t('monthly.workDone')}>{plan.workCount ? `${plan.workCompletedCount}/${plan.workCount}` : '—'}</td>
            <td data-label={t('review.expensesWithoutEvidence')} className={plan.expensesWithoutEvidence ? 'card-optional over-budget' : 'card-optional'}>
              {plan.expenseCount - plan.expensesWithoutEvidence}/{plan.expenseCount} {t('review.documented')}
            </td>
            <td data-label={t('review.missingEvidence')} className={plan.completedWithoutEvidence ? 'card-optional over-budget' : 'card-optional'}>
              {plan.completedCount - plan.completedWithoutEvidence}/{plan.completedCount} {t('review.documented')}
            </td>
            <td data-label={t('table.status')}><span className={`status-badge ${planTone(plan.status)}`}>{t(`monthly.planStatus.${plan.status}`)}</span></td>
            <td className="card-actions"><button className="text-btn" type="button" onClick={() => onOpenPlan?.(plan.id)}>{t('monthly.openPlan')}</button></td>
          </tr>)}</tbody>
        </table></div> : <div className="empty-state"><strong>{t('monthly.noPlans')}</strong><span>{t('table.noData')}</span></div>}
      </section>

      {!creating && <div className="button-row">
        <button className="primary-btn" type="button" onClick={() => setCreating(true)}>{t('monthly.createPlan')}</button>
      </div>}

      {creating && <form id="create-plan" className="form-panel" onSubmit={createPlan}>
        <div className="panel-header"><div>
          <h2>{t('monthly.createPlan')}</h2>
          <span>{monthLabel(month, language)}</span>
        </div></div>
        <div className="form-grid">
          <label className="form-field"><span>{t('app.businessOperation')}</span>
            {/* Switching operation keeps what has already been typed and only
                clears what the new operation cannot carry: the manager (who
                covers a different operation) and, on a primary operation, the
                supported-operation column that only the coordination function
                has. This used to replace the whole form state, which dropped
                `objectives` entirely and crashed the page on the next render. */}
            <select value={chosenOperation} onChange={(event) => setNewPlan({
              ...newPlan,
              operation: event.target.value,
              managerId: '',
              projectId: '',
              category: '',
              objectives: (newPlan.objectives || [{ ...emptyObjective }]).map((row) => ({
                ...row,
                supportsOperation: isSupportOperation(event.target.value) ? row.supportsOperation : ''
              }))
            })}>
              {plannable.map((operation) => <option key={operation.id} value={operation.id}>
                {operationName(operation.id, language)}
              </option>)}
            </select>
          </label>
          <label className="form-field"><span>{t('monthly.responsibleManager')}</span>
            <select required value={newPlan.managerId} onChange={(event) => setNewPlan({ ...newPlan, operation: chosenOperation, managerId: event.target.value })}>
              <option value="">{t('form.selectManager')}</option>
              {managerOptions.map((manager) => <option key={manager.id} value={manager.id}>{manager.name}</option>)}
            </select>
          </label>
          <label className="form-field"><span>{t('monthly.project')}</span>
            {/* Choosing the project brings its manager with it when none is
                picked yet: they are the one who will plan its weeks. */}
            <select required={projectOptions.length > 0} value={chosenProject} onChange={(event) => {
              const project = projectOptions.find((item) => item.id === event.target.value);
              const projectManager = project?.managerId && managerOptions.some((manager) => Number(manager.id) === Number(project.managerId))
                ? String(project.managerId) : '';
              setNewPlan({ ...newPlan, operation: chosenOperation, projectId: event.target.value, managerId: newPlan.managerId || projectManager });
            }}>
              <option value="">{t('monthly.chooseProject')}</option>
              {projectOptions.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
            {!projectOptions.length && <small className="field-hint">{t('monthly.noProjectInOperation')}</small>}
          </label>
        </div>

        {/* THE MONTH ITSELF: the commitments agreed with the managers in the
            meeting that happened outside this system. The Director types that
            list and is finished -- they do not break it into daily tasks, hand
            days out, or approve what the manager does afterwards. */}
        <ObjectiveEditor
          operation={chosenOperation}
          language={language}
          month={month}
          objectives={newPlan.objectives}
          onChange={(objectives) => setNewPlan({ ...newPlan, objectives })}
          t={t}
          rate={rate}
        />

        {/* Everything below is optional, and folded away so it cannot make the
            month look like a form to be completed. A Director who has just left
            the meeting types the objectives and saves. */}
        <details className="plan-optional">
          <summary>{t('plan.optionalDetails')}</summary>
          <div className="form-grid">
            {/* The figure the Director approves for the month. Optional: a month
                agreed as objectives alone has no ceiling, and the manager can
                record what the work cost without one. */}
            <label className="form-field"><span>{t('monthly.budgetYouApprove')}</span>
              <input type="number" inputMode="decimal" min="0" step="0.01" placeholder={t('monthly.budgetPlaceholder')}
                value={newPlan.approvedBudget}
                onChange={(event) => setNewPlan({ ...newPlan, approvedBudget: event.target.value })} />
              <small className="field-hint">{t('plan.budgetOptional')}</small>
              {Number(newPlan.approvedBudget) > 0 && rate && <small className="field-hint">
                {t('money.todayRate')}: {formatLocal(Number(newPlan.approvedBudget) * rate.rwfPerUsd, 'RWF')}
                {' · '}{formatLocal(Number(newPlan.approvedBudget) * rate.cdfPerUsd, 'CDF')}
              </small>}
            </label>
            <label className="form-field"><span>{t('monthly.businessCategory')}</span>
              <select value={newPlan.category} onChange={(event) => setNewPlan({ ...newPlan, category: event.target.value })}>
                <option value="">{t('form.selectCategory')}</option>
                {categoriesForOperation(chosenOperation).map((category) =>
                  <option key={category} value={category}>{categoryLabel(category, t)}</option>)}
              </select>
            </label>
            <label className="form-field form-field-wide"><span>{t('monthly.notes')}</span>
              <textarea rows="2" placeholder={t('monthly.objectivesPlaceholder')} value={newPlan.objective}
                onChange={(event) => setNewPlan({ ...newPlan, objective: event.target.value })} />
            </label>
          </div>
        </details>
        <p className="field-hint">{t('plan.createHintObjectives')}</p>
        {!managerOptions.length && <p className="decision-hint">{t('form.noManagerCovers')}</p>}
        <div className="form-submit-bar">
          <button className="primary-btn" type="submit" disabled={busy || !managerOptions.length}>{t('monthly.createPlan')}</button>
          <button className="text-btn" type="button" onClick={() => setCreating(false)}>{t('action.cancel')}</button>
        </div>
      </form>}
    </>}

    {/* An empty month says which month is not empty. The plan the Director
        wrote for next month is real work waiting for this manager, and a bare
        "not planned yet" on the current month hid it completely. */}
    {/* A manager with more than one plan this month picks the one to work on.
        One plan is opened for them (above); none is the empty state below. */}
    {!isDirector && review.operations.length > 1 && <section className="panel">
      <div className="panel-header"><div>
        <h2>{t('monthly.myPlan')}</h2>
        <span>{monthLabel(month, language)}</span>
      </div></div>
      <ul className="plan-choices">
        {review.operations.map((plan) => <li key={plan.id} className={plan.id === openPlanId ? 'row-selected' : undefined}>
          <span>
            <strong>{operationName(plan.operation, language)}</strong>
            {planName(plan) && <small className="muted-cell">{planName(plan)}</small>}
          </span>
          <button className="secondary-btn" type="button" onClick={() => onOpenPlan?.(plan.id)}>{t('monthly.openPlan')}</button>
        </li>)}
      </ul>
    </section>}

    {!isDirector && !review.operations.length && <div className="empty-state">
      <strong>{fill(t('monthly.nothingThisMonth'), { month: monthLabel(month, language) })}</strong>
      {elsewhere
        ? <>
          <span>{fill(t('monthly.planIsIn'), { month: monthLabel(elsewhere.month, language) })}</span>
          <button type="button" className="primary-btn" onClick={() => changeMonth(elsewhere.month)}>
            {fill(t('monthly.goToMonth'), { month: monthLabel(elsewhere.month, language) })}
          </button>
        </>
        : <span>{t('monthly.noPlanAnywhere')}</span>}
    </div>}

    {detail && openPlanId && detail.plan.id === openPlanId && <DetailView
      onClose={() => onClosePlan?.()}
      label={[operationName(detail.plan.operation, language), planName(detail.plan, detail.objectives), monthLabel(detail.plan.month, language)].filter(Boolean).join(' · ')}
    >
      <PlanDetail
        key={detail.plan.id}
        detail={detail}
        projects={projects}
        user={user}
        isDirector={isDirector}
        language={language}
        t={t}
        busy={busy}
        managers={managers}
        people={people}
        rate={rate}
        activityForm={activityForm}
        setActivityForm={setActivityForm}
        workForms={workForms}
        setWorkForms={setWorkForms}
        onAddWork={addWork}
        onStartWork={startPlannedWork}
        onOpenActivity={onOpenActivity}
        onStartMonth={startMonth}
        onReportDay={reportDay}
        onRemoveDay={removeDay}
        onCorrectDay={correctDay}
        onUploadDayProof={uploadDayProof}
        fetchJson={fetchJson}
        upload={upload}
        download={download}
        onOpenFile={onOpenFile}
        onReload={reloadMonth}
        onError={onError}
        onMessage={onMessage}
        onAddActivity={addActivity}
        onConfirm={confirmPlan}
        onReopen={reopenPlan}
        onSubmitReport={submitReport}
        onAttach={attachActivity}
        onUpdatePlan={updatePlan}
        offPlanActivities={offPlan}
        onDecideReport={decideReport}
        onRequestChange={requestChange}
        onClose={() => onClosePlan?.()}
      />
    </DetailView>}
  </>;
}

// Plan statuses in the plan's own trail read in the viewer's language.
// The month's commitments, as the Director types them.
//
// One line per commitment: what it is, how much of it, and what that is counted
// in. A blank line is always kept at the end so adding the next one is typing
// rather than pressing Add first; blank lines are dropped on save.
//
// The unit list is only a suggestion -- hectares, tons, systems, inspections,
// trips, cases -- because the four operations count completely different things
// and the system deliberately knows nothing about any of them.
// `rows` is defaulted and every field read through a fallback on purpose: this
// component is the whole create form, so one undefined here takes the entire
// monthly page down behind the error boundary rather than degrading. That is
// exactly what happened when the operation picker replaced the form state and
// dropped `objectives`.
function ObjectiveEditor({ objectives, onChange, t, operation, language, month, rate = null }) {
  const rows = Array.isArray(objectives) && objectives.length ? objectives : [{ ...emptyObjective }];
  // Whether a line carries anything yet. Written once so the "is it filled?"
  // test cannot drift between the numbering and the grow-a-new-line rule.
  const started = (row) => Boolean(String(row?.title ?? '').trim() || String(row?.targetQuantity ?? '').trim());

  const update = (index, patch) => {
    const next = rows.map((row, position) => (position === index ? { ...row, ...patch } : row));
    // Typing in the last line opens a fresh one underneath, so the list grows as
    // it is filled instead of needing a button between every entry.
    if (started(next[next.length - 1])) next.push({ ...emptyObjective });
    onChange(next);
  };

  const remove = (index) => {
    const next = rows.filter((row, position) => position !== index);
    onChange(next.length ? next : [{ ...emptyObjective }]);
  };

  // The spare trailing line is not numbered: it is not a commitment yet.
  const filled = rows.filter(started).length;
  // Only the coordination function's objectives name an operation they support.
  const isSupport = isSupportOperation(operation);

  return <div className="objective-editor">
    <h3 className="form-section-title">{t('plan.objectivesTitle')}</h3>
    <p className="field-hint">{t('plan.objectivesHint')}</p>
    {rows.map((row, index) => <div className="objective-row" key={index}>
      <span className="objective-index">{index < filled ? index + 1 : '+'}</span>
      <label className="form-field objective-title"><span>{t('plan.objectiveTitle')}</span>
        <input maxLength="500" placeholder={t('plan.objectiveTitlePlaceholder')}
          value={row.title ?? ''}
          onChange={(event) => update(index, { title: event.target.value })} />
      </label>
      {/* Target and "Counted in" keep their meaning -- how much, and what it is
          counted in -- and now say so under the box, with an example. */}
      <label className="form-field objective-target"><span>{t('plan.target')}</span>
        <input type="number" inputMode="decimal" min="0" step="0.01" placeholder={t('plan.targetPlaceholder')}
          value={row.targetQuantity ?? ''}
          onChange={(event) => update(index, { targetQuantity: event.target.value })} />
        <small className="field-hint">{t('plan.targetHint')}</small>
      </label>
      <label className="form-field objective-unit"><span>{t('plan.targetUnit')}</span>
        <input list="plan-units" maxLength="40" placeholder={t('plan.targetUnitPlaceholder')}
          value={row.targetUnit ?? ''}
          onChange={(event) => update(index, { targetUnit: event.target.value })} />
        <datalist id="plan-units">{UNIT_SUGGESTIONS.map((unit) => <option key={unit} value={unit} />)}</datalist>
        <small className="field-hint">{t('plan.targetUnitHint')}</small>
      </label>
      {/* The money this objective is expected to need, in USD -- optional,
          because many objectives need none. It is a planning figure: it is not
          approved by being typed and never changes the approved budget. The
          local currencies are shown at the rate the Director set, and only
          when one is set; nothing is converted at a guessed rate. */}
      <label className="form-field objective-amount"><span>{t('plan.plannedAmount')} (USD) {t('btq.optional')}</span>
        <input type="number" inputMode="decimal" min="0" step="0.01" placeholder="200"
          value={row.plannedAmount ?? ''}
          onChange={(event) => update(index, { plannedAmount: event.target.value })} />
        <small className="field-hint">{t('plan.plannedAmountHint')}</small>
        {row.plannedAmount !== '' && row.plannedAmount !== undefined && Number(row.plannedAmount) > 0 && <small className="field-hint">
          {/* rate.id is null when nobody has set a rate and the API is
              answering its built-in fallback: that is not a rate anybody
              chose, so it is not used to convert a plan. */}
          {rate?.id && rate.rwfPerUsd > 0
            ? `${formatLocal(Number(row.plannedAmount) * rate.rwfPerUsd, 'RWF')}${rate.cdfPerUsd > 0 ? ` · ${formatLocal(Number(row.plannedAmount) * rate.cdfPerUsd, 'CDF')}` : ''} · ${fill(t('plan.atRate'), { rate: formatLocal(rate.rwfPerUsd, 'RWF') })}`
            : t('plan.noRate')}
        </small>}
      </label>
      {/* When it is due. Optional: blank means the end of the month, which is
          what every objective meant before this field existed. Held inside the
          month so a deadline cannot fall outside the plan it belongs to. */}
      <label className="form-field objective-deadline"><span>{t('plan.deadline')}</span>
        <input type="date" value={row.deadline ?? ''}
          min={month ? `${month}-01` : undefined} max={month ? monthEnd(month) : undefined}
          onChange={(event) => update(index, { deadline: event.target.value })} />
        <small className="field-hint">{t('plan.deadlineHint')}</small>
      </label>
      {/* Movement & Facilitation coordinates FOR the three primary operations,
          so each of its objectives says which one it serves: "50 transport
          trips" becomes "50 transport trips for Mining". Not shown on a primary
          operation's own plan -- Mining's objectives support nothing, they
          produce -- and the server refuses the field there. */}
      {isSupport && <label className="form-field objective-supports"><span>{t('plan.supportsOperation')}</span>
        <select value={row.supportsOperation || ''}
          onChange={(event) => update(index, { supportsOperation: event.target.value })}>
          <option value="">{t('plan.supportsAll')}</option>
          {PRIMARY_OPERATIONS.map((primary) => <option key={primary.id} value={primary.id}>
            {operationName(primary.id, language)}
          </option>)}
        </select>
      </label>}
      {rows.length > 1 && <button type="button" className="text-btn objective-remove"
        onClick={() => remove(index)} title={t('action.remove')}>{t('action.remove')}</button>}
    </div>)}
  </div>;
}

// The month-end report, as the system compiles it (section 19).
//
// Target against actual, one line per commitment, with the overall completion
// and how many daily updates it was built from. Nothing here is typed: it is
// read from /month-report, which derives every figure from the manager's own
// records -- so "the Admin should be able to view this report without manually
// compiling information" is literally what happens.
//
// Loaded when the section is opened rather than with the month, because most
// visits to a month are to record a day, not to read the summary.
function MonthReport({ planId, t, fetchJson, onError }) {
  const [report, setReport] = useState(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open || report) return;
    let live = true;
    fetchJson(`/api/monthly-plans/${planId}/month-report`)
      .then((data) => { if (live) setReport(data); })
      .catch((error) => onError(error.message));
    return () => { live = false; };
  }, [open, report, planId, fetchJson, onError]);

  // A month reopened or worked on since it was last read should not show a
  // stale table, so the cache is dropped whenever the month changes.
  useEffect(() => { setReport(null); }, [planId]);

  return <details className="form-more month-report" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{t('report.monthEndTitle')}</summary>
    {!report ? <p className="field-hint">{t('report.loading')}</p> : <>
      <div className="table-wrap"><table className="card-table">
        <thead><tr>
          <th>{t('plan.objectiveColumn')}</th>
          <th>{t('report.target')}</th>
          <th>{t('report.actual')}</th>
          <th>{t('report.percent')}</th>
        </tr></thead>
        <tbody>{report.objectives.map((objective) => <tr key={objective.id}>
          <td className="card-title-cell"><strong>{objective.title}</strong>
            {objective.supportsOperation && <small>{fill(t('plan.supportsBadge'), {
              operation: operationName(objective.supportsOperation, displayLanguage())
            })}</small>}</td>
          <td data-label={t('report.target')}>{objective.targetQuantity === null
            ? <span className="muted-cell">&mdash;</span>
            : `${objective.targetQuantity} ${objective.targetUnit}`}</td>
          <td data-label={t('report.actual')}>{objective.actual} {objective.targetUnit}</td>
          <td data-label={t('report.percent')}>{objective.percent === null
            ? <span className="muted-cell">{t('plan.notCounted')}</span>
            : <strong className={objective.complete ? 'is-done' : ''}>{objective.percent}%</strong>}</td>
        </tr>)}</tbody>
      </table></div>
      {/* A coordination month, read the way it is actually used: not "50 trips"
          but how much support went to each operation that needed it. */}
      {report.supportByOperation?.length > 0 && <div className="support-summary">
        <h4 className="form-section-title">{t('plan.supportSummary')}</h4>
        <ul>{report.supportByOperation.map((group) => <li key={group.operation}>
          <span>{operationName(group.operation, displayLanguage())}</span>
          <strong>{group.percent === null ? '—' : `${group.percent}%`}</strong>
          <small>{fill(t('plan.supportCounts'), { objectives: group.objectives, updates: group.updates })}</small>
        </li>)}</ul>
      </div>}
      <div className="totals-line">
        {report.overallCompletion !== null && report.overallCompletion !== undefined
          && <span>{t('report.overallCompletion')}: <strong>{report.overallCompletion}%</strong></span>}
        <span>{t('report.dailyUpdates')}: <strong>{report.dailyUpdateCount}</strong></span>
        {report.totalSpent > 0 && <span>{t('monthly.totalSpent')}: <strong>{formatUsd(report.totalSpent)}</strong></span>}
      </div>
    </>}
  </details>;
}

function planTrailValue(field, value, t) {
  if (value === null || value === undefined || value === '') return '—';
  if (field === 'status') {
    const key = `monthly.planStatus.${value}`;
    const label = t(key);
    return label === key ? value : label;
  }
  return value;
}

function planTone(status) {
  if (status === 'Confirmed' || status === 'In Progress') return 'tone-active';
  if (status === 'Completed') return 'tone-done';
  if (status === 'Closed') return 'tone-stopped';
  return 'tone-waiting';
}

// The month, opened for work: START WORK, then a day at a time.
//
// THE MONTH IS THE WORK. The Director wrote one objective with a target; the
// manager of that operation starts it and reports each working day against the
// same record. Nothing is created, assigned or handed over, and nothing here
// leaves My Month -- the plan becomes the workspace where it already is.
//
// The day is the record. What it cost is one of its fields and may be nothing:
// a day of clearing by hand costs no money and is still a day's work.
function MonthWorkspace({ plan, objectives = [], reports: allReports, t, language, busy, canWork, onStart, onReport, onRemoveReport, onCorrectReport, userId, reportStatus, onUploadProof, onOpenFile }) {
  const today = todayLocal();
  const blank = { date: inMonth(today, plan.month), objectiveId: '', quantityDone: '', cost: '', notes: '', workStatus: '', remarks: '' };
  const [form, setForm] = useState(blank);
  const [proof, setProof] = useState([]);
  const [editing, setEditing] = useState(null);
  const dialog = useDialog();

  // A manager sees only the last day they recorded -- the one they may still
  // correct -- and the Director sees every day. The days arrive newest first.
  // The rest are not deleted: they stay in the database, in the month's totals
  // below, in the Director's view of this page and in Reports.
  const managerView = Boolean(onCorrectReport);
  const reports = managerView
    ? allReports.filter((report) => report.submittedBy === userId).slice(0, 1)
    : allReports;
  // What PUT .../reports/:id accepts, so Edit is only offered where the save
  // can land: the month open and its month-end report not with the Director.
  const correctable = managerView && plan.status !== 'Closed' && !['Submitted', 'Accepted'].includes(reportStatus);
  const saveCorrection = async (event) => {
    event.preventDefault();
    const saved = await onCorrectReport(editing.report, {
      quantityDone: editing.quantityDone === '' ? 0 : Number(editing.quantityDone),
      cost: editing.cost === '' ? 0 : Number(editing.cost),
      notes: editing.notes,
      workStatus: editing.workStatus,
      remarks: editing.remarks
    });
    if (saved) setEditing(null);
  };

  const started = plan.status === 'In Progress' || plan.status === 'Completed' || allReports.length > 0;
  const open = plan.status !== 'Closed';
  const finished = plan.status === 'Completed';

  // Which commitment this day counted towards. A month with a single objective
  // needs no choosing -- it is picked for the manager, because a dropdown with
  // one entry is a question with one answer.
  const only = objectives.length === 1 ? objectives[0] : null;
  const chosenId = form.objectiveId || (only ? String(only.id) : '');
  const chosen = objectives.find((objective) => String(objective.id) === String(chosenId)) || null;

  // The unit and the remainder both come from the chosen objective, so "how much
  // today?" is asked in hectares for the cultivation and in systems for the
  // equipment without the manager having to remember which.
  const counted = Boolean(chosen && chosen.targetQuantity !== null && chosen.targetQuantity !== undefined);
  const typed = Number(form.quantityDone || 0);
  const overTarget = counted && typed > chosen.quantityRemaining;
  const needsObjective = objectives.length > 0 && !chosen;
  // The daily form generated for the chosen objective. Empty object when no
  // objective is chosen yet, so every read below falls back to the generic
  // wording rather than needing a guard of its own.
  const shape = chosen?.form || {};
  // Same test as the server's empty-day refusal: any one field is a day.
  const nothingTyped = !form.quantityDone && !form.cost && !form.notes.trim()
    && !form.workStatus.trim() && !form.remarks.trim();

  const submit = async (event) => {
    event.preventDefault();
    const saved = await onReport({
      date: form.date,
      objectiveId: chosen ? chosen.id : undefined,
      quantityDone: form.quantityDone === '' ? 0 : Number(form.quantityDone),
      cost: form.cost === '' ? 0 : Number(form.cost),
      notes: form.notes,
      workStatus: form.workStatus,
      remarks: form.remarks
    }, proof);
    // The date and the objective are kept: a manager writing up several days at
    // once is usually still on the same commitment.
    if (saved) { setForm({ ...blank, date: form.date, objectiveId: form.objectiveId }); setProof([]); }
  };

  const remove = async (report) => {
    const reason = await dialog.prompt({
      title: t('plan.removeDay'),
      message: `${formatDate(report.date, language)} · ${report.quantityDone} ${plan.targetUnit}`,
      label: t('field.reason'),
      confirmLabel: t('action.remove')
    });
    if (reason === null) return;
    await onRemoveReport(report, reason);
  };

  return <section className="month-work">
    {/* WHAT MUST BE DONE THIS MONTH, AND WHAT IS ALREADY DONE -- the manager's
        whole screen, at the top, before anything else. Every figure here is
        summed from the days below it; none of it is typed by anybody. */}
    {objectives.length > 0 && <div className="objective-board">
      <h3 className="form-section-title">{t('plan.objectivesTitle')}</h3>
      {objectives.map((objective) => <div className="objective-card" key={objective.id}>
        <div className="objective-card-head">
          <strong>{objective.title}</strong>
          {/* Nothing recorded yet is said in words, not as a 0% that reads
              like a measured result. */}
          {objective.percent === null
            ? <span className="objective-percent muted-cell">{t('plan.notCounted')}</span>
            : !objective.updateCount
              ? <span className="objective-percent muted-cell">{t('plan.noProgressYet')}</span>
              : <span className={`objective-percent${objective.complete ? ' is-done' : ''}`}>{objective.percent}%</span>}
        </div>
        {/* Where it stands and when it is due, in the manager's words. The
            state is derived from the figures, never typed (objectiveState). */}
        <div className="objective-meta">
          <span className={`status-badge ${objectiveStateTone(objectiveState(objective))}`}>
            {t(`plan.objectiveState.${objectiveState(objective)}`)}
          </span>
          <small className="muted-cell">{t('plan.deadline')}: {objective.deadline ? formatDate(objective.deadline, language) : t('plan.deadlineMonthEnd')}</small>
          {objective.plannedAmount !== null && objective.plannedAmount !== undefined
            && <small className="muted-cell">{t('plan.plannedAmount')}: {formatUsd(objective.plannedAmount)}</small>}
        </div>
        {/* Support work always says who it is for, so a coordination month never
            reads as a set of unattached numbers. */}
        {objective.supportsOperation && <span className="supports-badge">
          {fill(t('plan.supportsBadge'), { operation: operationName(objective.supportsOperation, language) })}
        </span>}
        {objective.percent !== null && <>
          <div className="objective-bar"><span style={{ width: `${objective.percent}%` }} /></div>
          <div className="objective-figures">
            <span>{fill(t('plan.doneOfTarget'), {
              done: objective.quantityDone, target: objective.targetQuantity, unit: objective.targetUnit
            })}</span>
            {!objective.complete && <span className="muted-cell">{fill(t('plan.leftToDo'), {
              amount: objective.quantityRemaining, unit: objective.targetUnit
            })}</span>}
          </div>
        </>}
        {objective.percent === null && objective.quantityDone > 0 && <div className="objective-figures">
          <span>{objective.quantityDone} {objective.targetUnit}</span>
        </div>}
      </div>)}
    </div>}

    {/* Not started: one button, and nothing else to think about. */}
    {!started && canWork && open && <div className="next-step next-step-action month-start">
      <div className="next-step-text">
        <strong>{t('plan.readyTitle')}</strong>
        <p>{t('plan.readyText')}</p>
      </div>
      <div className="next-step-actions">
        <button type="button" className="primary-btn" disabled={busy} onClick={onStart}>{t('plan.startWork')}</button>
      </div>
    </div>}

    {finished && <p className="month-finished">{t('plan.targetReached')}</p>}

    {/* Started: the day's report, at the top, because that is what the manager
        came here to do. */}
    {started && canWork && open && !finished && <form id="day-form" className="decision-form day-form" onSubmit={submit}>
      <h3 className="form-section-title">{t('plan.dailyReport')}</h3>
      <p className="field-hint">{t('plan.dailyReportHint')}</p>
      {/* The fields run in DAY_COLUMNS order under the same headers the plan's
          day table, the report screen and the exports print (day.* keys), so
          the sheet the Director downloads reads like the form it was typed
          into. The wording generated for the objective (objectiveForm.js)
          stays, as the hint and placeholder under each header rather than as
          a header of its own. */}
      <div className="form-grid">
        <label className="form-field"><span>{t('day.date')}</span>
          <input required type="date" value={form.date}
            min={`${plan.month}-01`} max={monthEnd(plan.month)}
            onChange={(event) => setForm({ ...form, date: event.target.value })} />
        </label>
        {/* Which commitment today's work counted towards. Shown even when the
            month has only one -- pre-chosen -- so the Activity column is on the
            form exactly as it is on the export. */}
        {objectives.length > 0 && <label className="form-field form-field-wide"><span>{t('day.activity')}</span>
          <select required value={chosenId} disabled={Boolean(only)}
            onChange={(event) => setForm({ ...form, objectiveId: event.target.value, quantityDone: '' })}>
            {!only && <option value="">{t('plan.chooseObjective')}</option>}
            {objectives.map((objective) => <option key={objective.id} value={objective.id}
              disabled={objective.complete}>
              {objective.title}{objective.percent === null ? '' : ` (${objective.percent}%)`}
            </option>)}
          </select>
        </label>}
        <label className="form-field form-field-wide"><span>{t('day.description')}</span>
          <textarea rows="2" placeholder={shape.notesHint || shape.notesLabel || t('plan.dayNotesHint')} value={form.notes}
            onChange={(event) => setForm({ ...form, notes: event.target.value })} />
        </label>
        {/* The objective's own question -- "Tonnes extracted today" on the ore,
            "Inspections completed today" on the inspections -- is the hint. */}
        {counted && <label className="form-field">
          <span>{t('day.quantity')}{chosen.targetUnit && ` (${chosen.targetUnit})`}</span>
          <input type="number" inputMode="decimal" min="0" step={shape.step || 0.01}
            placeholder={shape.placeholder || '0'}
            value={form.quantityDone}
            onChange={(event) => setForm({ ...form, quantityDone: event.target.value })} />
          {/* One tap for a typical day, where this kind of work has one. Never
              more than what is left, so a button cannot push past the target. */}
          {shape.quickAmounts?.length > 0 && <div className="quick-amounts">
            {shape.quickAmounts
              .filter((amount) => amount <= chosen.quantityRemaining)
              .map((amount) => <button key={amount} type="button" className="quick-amount"
                onClick={() => setForm({ ...form, quantityDone: String(amount) })}>
                {amount} {chosen.targetUnit}
              </button>)}
          </div>}
          {shape.amountLabel && <small className="field-hint">{shape.amountLabel}</small>}
          <small className="field-hint">{fill(t('plan.leftToDo'), { amount: chosen.quantityRemaining, unit: chosen.targetUnit })}</small>
          {shape.amountHint && <small className="field-hint">{shape.amountHint}</small>}
        </label>}
        <label className="form-field"><span>{t('day.cost')}</span>
          <input type="number" inputMode="decimal" min="0" step="0.01" placeholder="0"
            value={form.cost}
            onChange={(event) => setForm({ ...form, cost: event.target.value })} />
          {/* Said plainly, because the whole point is that a working day need
              not cost anything and people expect a form to demand a figure. */}
          <small className="field-hint">{t('plan.costOptional')}</small>
        </label>
        {/* The manager's own word for where the work stands -- free text, never
            a list, and never an approval (server: readWorkStatus). */}
        <label className="form-field"><span>{t('day.status')}</span>
          <input maxLength={100} placeholder={t('plan.dayStatusHint')} value={form.workStatus}
            onChange={(event) => setForm({ ...form, workStatus: event.target.value })} />
        </label>
        <label className="form-field form-field-wide"><span>{t('day.remarks')}</span>
          <textarea rows="2" maxLength={4000} placeholder={t('plan.dayRemarksHint')} value={form.remarks}
            onChange={(event) => setForm({ ...form, remarks: event.target.value })} />
        </label>
      </div>
      <h4 className="form-section-title">{t('day.photos')}</h4>
      {shape.evidenceLabel && <p className="field-hint">{shape.evidenceLabel}</p>}
      <FilePicker files={proof} onChange={setProof} disabled={busy} />
      <div className="form-submit-bar">
        {overTarget && <p className="form-missing">{fill(t('plan.overTarget'), { amount: chosen.quantityRemaining, unit: chosen.targetUnit })}</p>}
        <button className="primary-btn" type="submit" disabled={busy || nothingTyped || overTarget || needsObjective}>
          {t('plan.saveDay')}
        </button>
      </div>
    </form>}

    {/* Everything reported so far. */}
    <h3 className="form-section-title">{t(managerView ? 'home.myLatestUpdate' : 'plan.workHistory')}</h3>
    {reports.length ? <>
      <div className="table-wrap"><table className="card-table">
        {/* The same columns, in the same order, as the form above and the
            exported report (DAY_COLUMNS). */}
        <thead><tr>
          {DAY_COLUMNS.map((column) => <th key={column}>{t(`day.${column}`)}</th>)}
          <th>{t('table.actions')}</th>
        </tr></thead>
        {/* Each day shows the commitment it served and that objective's own
            unit -- a month counts hectares and systems at the same time, so one
            unit for the whole table would be wrong on most rows. */}
        <tbody>{reports.map((report) => {
          const against = objectives.find((objective) => objective.id === report.objectiveId) || null;
          if (editing?.report.id === report.id) {
            const unit = against?.targetUnit || plan.targetUnit;
            // The date and the activity are fixed once recorded (the route
            // refuses to move them), so they head the correction, not inputs.
            return <tr key={report.id}><td colSpan={DAY_COLUMNS.length + 1}>
              <form className="update-edit" onSubmit={saveCorrection}>
                <strong>{formatDate(report.date, language)}{against && <> &middot; {against.title}</>}</strong>
                <label className="form-field form-field-wide"><span>{t('day.description')}</span>
                  <textarea rows="3" maxLength={4000} value={editing.notes}
                    onChange={(event) => setEditing({ ...editing, notes: event.target.value })} />
                </label>
                <label className="form-field"><span>{t('day.quantity')}{unit && ` (${unit})`}</span>
                  <input type="number" min="0" step="any" inputMode="decimal" value={editing.quantityDone}
                    onChange={(event) => setEditing({ ...editing, quantityDone: event.target.value })} />
                </label>
                <label className="form-field"><span>{t('day.cost')}</span>
                  <input type="number" min="0" step="0.01" inputMode="decimal" value={editing.cost}
                    onChange={(event) => setEditing({ ...editing, cost: event.target.value })} />
                </label>
                <label className="form-field"><span>{t('day.status')}</span>
                  <input maxLength={100} placeholder={t('plan.dayStatusHint')} value={editing.workStatus}
                    onChange={(event) => setEditing({ ...editing, workStatus: event.target.value })} />
                </label>
                <label className="form-field form-field-wide"><span>{t('day.remarks')}</span>
                  <textarea rows="2" maxLength={4000} value={editing.remarks}
                    onChange={(event) => setEditing({ ...editing, remarks: event.target.value })} />
                </label>
                <div className="button-row">
                  <button className="primary-btn" type="submit" disabled={busy}>{t('action.saveCorrection')}</button>
                  <button className="text-btn" type="button" disabled={busy} onClick={() => setEditing(null)}>{t('action.cancel')}</button>
                </div>
              </form>
            </td></tr>;
          }
          const none = <span className="muted-cell">&mdash;</span>;
          const cell = {
            date: <td key="date" className="card-title-cell"><strong>{formatDate(report.date, language)}</strong>
              <small>{report.submittedByName}</small></td>,
            activity: <td key="activity" data-label={t('day.activity')}>{against ? against.title : none}</td>,
            description: <td key="description" data-label={t('day.description')}>{report.notes || none}</td>,
            quantity: <td key="quantity" data-label={t('day.quantity')}>{report.quantityDone
              ? <strong>{report.quantityDone} {against ? against.targetUnit : plan.targetUnit}</strong> : none}</td>,
            cost: <td key="cost" data-label={t('day.cost')}>{report.cost ? formatUsd(report.cost) : <span className="muted-cell">{t('plan.noCost')}</span>}</td>,
            status: <td key="status" data-label={t('day.status')}>{report.workStatus || none}</td>,
            remarks: <td key="remarks" data-label={t('day.remarks')}>{report.remarks || none}</td>,
            photos: <td key="photos" data-label={t('day.photos')}>{report.evidence?.length
              ? report.evidence.map((file) => <button key={file.id} type="button" className="text-btn"
                onClick={() => onOpenFile(file.path)}>{file.originalName}</button>)
              : none}</td>
          };
          return <tr key={report.id}>
          {DAY_COLUMNS.map((column) => cell[column])}
          <td className="card-actions">
            {correctable && <button type="button" className="text-btn" disabled={busy} onClick={() => setEditing({
              report, quantityDone: String(report.quantityDone || ''), cost: String(report.cost || ''), notes: report.notes || '',
              workStatus: report.workStatus || '', remarks: report.remarks || ''
            })}>{t('action.correctDay')}</button>}
            {canWork && open && !finished && <UploadDayProof report={report} busy={busy} t={t} onUpload={onUploadProof} />}
            {onRemoveReport && open && <button type="button" className="text-btn" disabled={busy}
              onClick={() => remove(report)}>{t('action.remove')}</button>}
          </td>
        </tr>;
        })}</tbody>
      </table></div>
      <div className="totals-line">
        {plan.overallProgress !== null && plan.overallProgress !== undefined
          && <span>{t('plan.overallProgress')}: <strong>{plan.overallProgress}%</strong></span>}
        <span>{t('monthly.totalSpent')}: <strong>{formatUsd(plan.reportedCost)}</strong></span>
        <span>{t('plan.daysWorked')}: <strong>{plan.daysWorked}</strong></span>
        {counted && <span>{t('plan.remainingWork')}: <strong>{plan.quantityRemaining} {plan.targetUnit}</strong></span>}
      </div>
    </> : <div className="empty-state">
      <strong>{t('plan.noDaysYet')}</strong>
      <span>{canWork ? t('plan.noDaysYetHint') : t('plan.noDaysYetAdmin')}</span>
    </div>}
  </section>;
}

// Adding proof to a day already reported, without leaving the table.
function UploadDayProof({ report, busy, t, onUpload }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState([]);
  if (!open) {
    return <button type="button" className="text-btn" onClick={() => setOpen(true)}>{t('plan.addProof')}</button>;
  }
  return <form className="day-proof" onSubmit={async (event) => {
    event.preventDefault();
    const saved = await onUpload(report, files);
    if (saved) { setFiles([]); setOpen(false); }
  }}>
    <FilePicker files={files} onChange={setFiles} disabled={busy} />
    <button className="secondary-btn compact" type="submit" disabled={busy || !files.length}>{t('action.uploadEvidence')}</button>
  </form>;
}

// A date inside the plan's month: today when the month is the current one, and
// its first day otherwise, so the picker never opens on an invalid day.
function inMonth(date, month) {
  return String(date).slice(0, 7) === month ? date : `${month}-01`;
}

// The workspace: the Director's own planned activity, opened for work.
//
// THE POINT OF IT: the manager executes the activity the Director planned. There
// is no second record, no "work request", nothing created when they press Work --
// the same row gains a progress figure, what was actually done, the days it took,
// its expenses and its photos. So the Director reviewing the month afterwards is
// looking at the thing they planned, with the doing of it attached.
//
// It opens inside the card. Nothing about the address, the sidebar or the page
// changes, because leaving the month to record a day's work was the thing that
// made the month feel like somebody else's screen.
//
// Everything below reuses what already exists: GET /api/activities/:id for the
// record, ExpensePanel for the spending, EvidenceUpload/EvidenceList for the
// photos, and the completion route for finishing. Only the progress fields are
// new, and they are columns on the activity, not a system of their own.
function Workspace({ activity, plan, user, t, language, busy, fetchJson, upload, onOpenFile, onChanged, onError, onMessage }) {
  // Once a planned activity has days of work under it, the money and the photos
  // belong to the days -- the expense route refuses the heading, which is what
  // stops the same budget appearing to be available twice.
  const hasDays = Number(activity.workCount) > 0;
  const [detail, setDetail] = useState(null);
  const [failed, setFailed] = useState(false);
  const [form, setForm] = useState(null);
  const dialog = useDialog();
  // Each load is numbered so a slow answer for a card opened earlier cannot
  // overwrite the one the reader is looking at now.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const [result, money] = await Promise.all([
        fetchJson(`/api/activities/${encodeURIComponent(activity.id)}`),
        fetchJson(`/api/activities/${encodeURIComponent(activity.id)}/expenses`)
      ]);
      if (request !== latest.current) return;
      setDetail({ ...result, ...money });
      setFailed(false);
      setForm({
        progress: String(result.activity.progress ?? 0),
        workPerformed: result.activity.workPerformed || '',
        daysWorked: result.activity.daysWorked ? String(result.activity.daysWorked) : '',
        managerNote: result.activity.managerNote || ''
      });
    } catch (loadError) {
      if (request !== latest.current) return;
      setFailed(true);
      onError(loadError.message);
    }
  }, [fetchJson, activity.id, onError]);

  useEffect(() => { load(); }, [load]);

  if (failed) return <div className="workspace"><p className="planned-empty">{t('work.couldNotOpen')}</p></div>;
  if (!detail || !form) return <div className="workspace"><p className="planned-empty">{t('app.loading')}</p></div>;

  const record = detail.activity;
  const expenses = detail.expenses || [];
  const evidence = detail.evidence || [];
  // The API is the judge of the money: its own totals rather than a sum worked
  // out here, which could disagree with what the spend check enforces.
  const spent = detail.totalSpent ?? 0;
  const remaining = detail.remaining ?? Math.round(((detail.approvedBudget ?? 0) - spent) * 100) / 100;
  const open = plan.status !== 'Closed';
  const live = !['Completed', 'Rejected', 'Cancelled'].includes(record.status);
  const handedBack = Boolean(record.completionSubmittedAt) && record.status !== 'Completed';
  const canWork = open && live && !handedBack;

  const changed = form.progress !== String(record.progress ?? 0)
    || form.workPerformed.trim() !== (record.workPerformed || '')
    || (form.daysWorked === '' ? 0 : Number(form.daysWorked)) !== Number(record.daysWorked || 0)
    || form.managerNote.trim() !== (record.managerNote || '');

  const saveProgress = async () => {
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(record.id)}/progress`, {
        method: 'PATCH',
        body: JSON.stringify({
          progress: Number(form.progress || 0),
          workPerformed: form.workPerformed,
          daysWorked: form.daysWorked === '' ? 0 : Number(form.daysWorked),
          managerNote: form.managerNote
        })
      });
      onMessage(t('work.saved'));
      await load();
      await onChanged();
    } catch (saveError) { onError(saveError.message); }
  };

  const recordExpense = async (payload, reset, receipts) => {
    try {
      const saved = await fetchJson(`/api/activities/${encodeURIComponent(record.id)}/expenses`, {
        method: 'POST', body: JSON.stringify(payload)
      });
      // The receipt is attached to the expense it belongs to, exactly as the
      // record screen does it, so the Director sees the two together.
      for (const file of receipts || []) {
        const data = new FormData();
        data.append('kind', 'Receipt');
        data.append('evidenceType', 'payment');
        data.append('expenseId', String(saved.expense.id));
        data.append('files', file);
        await upload(`/api/activities/${encodeURIComponent(record.id)}/evidence`, data);
      }
      onMessage(fill(t('msg.expenseRecorded'), {
        amount: formatUsd(payload.amount),
        remaining: formatUsd(Math.round((remaining - Number(payload.amount || 0)) * 100) / 100)
      }));
      reset?.();
      await load();
      await onChanged();
      return true;
    } catch (expenseError) { onError(expenseError.message); return false; }
  };

  const uploadEvidence = async (formData) => {
    try {
      await upload(`/api/activities/${encodeURIComponent(record.id)}/evidence`, formData);
      onMessage(t('work.evidenceAdded'));
      await load();
      await onChanged();
      return true;
    } catch (uploadError) { onError(uploadError.message); return false; }
  };

  const markCompleted = async () => {
    const note = await dialog.prompt({
      title: t('work.markCompleted'),
      message: record.activity,
      label: t('review.noteForDirector'),
      multiline: true,
      confirmLabel: t('work.markCompleted')
    });
    if (note === null) return;
    try {
      await fetchJson(`/api/activities/${encodeURIComponent(record.id)}/completion`, {
        method: 'POST', body: JSON.stringify({ note })
      });
      onMessage(t('work.sentForCheck'));
      await load();
      await onChanged();
    } catch (finishError) { onError(finishError.message); }
  };

  return <div className="workspace">
    <h4>{t('work.workspace')}</h4>

    {handedBack && <p className="workspace-waiting">{t('work.waitingForDirector')}</p>}
    {record.status === 'Needs Correction' && <p className="workspace-waiting">
      {record.adminNote || t('review.sentBackToYou')}
    </p>}

    <div className="form-grid">
      <label className="form-field form-field-wide"><span>{t('work.progress')}</span>
        {/* A slider, because a percentage is the one number people guess at and
            typing it on a phone keyboard is the slowest way to say "about half". */}
        <span className="progress-row">
          <input type="range" min="0" max="100" step="5" value={form.progress} disabled={!canWork}
            onChange={(event) => setForm({ ...form, progress: event.target.value })} />
          <strong>{form.progress}%</strong>
        </span>
      </label>
      <label className="form-field form-field-wide"><span>{t('work.workPerformed')}</span>
        <textarea rows="3" placeholder={t('work.workPerformedHint')} value={form.workPerformed} disabled={!canWork}
          onChange={(event) => setForm({ ...form, workPerformed: event.target.value })} />
      </label>
      <label className="form-field"><span>{t('work.daysWorked')}</span>
        <input type="number" inputMode="decimal" min="0" step="0.5" value={form.daysWorked} disabled={!canWork}
          onChange={(event) => setForm({ ...form, daysWorked: event.target.value })} />
      </label>
      <label className="form-field form-field-wide"><span>{t('work.notes')}</span>
        <textarea rows="2" placeholder={t('work.notesHint')} value={form.managerNote} disabled={!canWork}
          onChange={(event) => setForm({ ...form, managerNote: event.target.value })} />
      </label>
    </div>

    {canWork && <div className="workspace-actions">
      <button type="button" className="primary-btn" disabled={busy || !changed} onClick={saveProgress}>
        {t('work.saveProgress')}
      </button>
    </div>}

    {/* The money on this activity, recorded here and belonging to it. */}
    <h4>{t('work.money')}</h4>
    <div className="planned-figures">
      <span><small>{t('money.approved')}</small><strong>{formatUsd(detail.approvedBudget ?? 0)}</strong></span>
      <span><small>{t('monthly.totalSpent')}</small><strong>{formatUsd(spent)}</strong></span>
      <span><small>{t('money.left')}</small>
        <strong className={remaining < 0 ? 'over-budget' : undefined}>{formatUsd(remaining)}</strong></span>
    </div>
    {hasDays && <p className="workspace-waiting">{t('work.moneyOnTheDays')}</p>}
    <ExpensePanel
      expenses={expenses}
      summary={{ totalSpent: spent, remaining }}
      canRecord={canWork && !hasDays}
      onRecord={recordExpense}
      canRemove={false}
      busy={busy}
      showSummary={false}
    />

    {/* And the photos and receipts, on the same activity. */}
    <h4>{t('work.evidence')}</h4>
    {canWork && <EvidenceUpload expenses={expenses} busy={busy} onUpload={uploadEvidence} />}
    <EvidenceList activity={record} evidence={evidence} onOpenFile={onOpenFile} canRemove={false} busy={busy} />

    {canWork && <div className="workspace-actions workspace-finish">
      <button type="button" className="secondary-btn" disabled={busy} onClick={markCompleted}>
        {t('work.markCompleted')}
      </button>
      <small>{t('work.markCompletedHint')}</small>
    </div>}
  </div>;
}

// One planned activity, with the days of work underneath it.
//
// This is the screen the whole two-level model exists for. The Director wrote the
// planned activity and its budget; the manager breaks it into the days that will
// finish it; and both of them read the same block -- what was promised, what has
// been given out to the days, what has been spent, and how many of those days are
// done. The Director watching the month is watching this.
function PlannedActivity({
  item, plan, user, t, language, busy, people, canAssignWork, form, setForm, onAddWork, onStart, onOpen,
  isMine, fetchJson, upload, onOpenFile, onReload, onError, onMessage
}) {
  const [open, setOpen] = useState(false);
  // Whether the workspace is open on this card. Held here and nowhere else: no
  // address changes, no sidebar changes, no page changes -- opening the work is
  // opening this card, which is what stopped the month feeling like somebody
  // else's screen the moment there was anything to do in it.
  const [working, setWorking] = useState(false);
  // Giving the work to somebody else is a choice, not the only way in. The form
  // used to be the only thing on a planned activity, so a manager looking at the
  // month the Director had planned for them could not tell that they were simply
  // meant to get on with it -- there was no "start" anywhere, only a form asking
  // them to invent work that had already been planned.
  const [delegating, setDelegating] = useState(false);
  const journey = activityJourney(item);
  const dead = ['Rejected', 'Cancelled'].includes(item.status);
  // Nothing left to give out means no form: an empty form that can only be
  // refused is worse than no form at all.
  const canAssign = canAssignWork && !dead && item.uncommitted > 0;
  // The one thing to do on this activity, from the same rule the record screen
  // and the work cards use. Starting happens here in a tap; anything needing a
  // photo or a figure opens the record, where the form for it lives.
  const step = nextAction({ ...item, monthlyPlanId: plan.id, planStatus: plan.status }, user, t);
  // WORK -> CONTINUE WORK -> COMPLETED. The label follows the activity's own
  // state, so leaving the month and coming back shows the same thing: the state
  // lives on the record, not in this component.
  const finished = item.status === 'Completed';
  const waitingOnDirector = Boolean(item.completionSubmittedAt) && !finished;
  const startedAlready = item.status === 'In Progress' || item.progress > 0
    || item.status === 'Needs Correction';
  let workButton = null;
  if (!isMine) {
    // Not this reader's work: the button belongs to whoever carries it.
    workButton = !step.done
      ? <button type="button" className="primary-btn" onClick={() => onOpen(item.id)}>{step.label}</button>
      : null;
  } else if (finished) {
    workButton = <span className="status-badge tone-done work-done">{t('work.completed')}</span>;
  } else if (waitingOnDirector) {
    workButton = <span className="status-badge tone-waiting">{t('work.withDirector')}</span>;
  } else if (dead) {
    workButton = null;
  } else if (plan.status === 'Draft') {
    // Nothing to work against until the Director confirms the budget.
    workButton = <span className="status-badge tone-waiting">{t('work.waitingForBudget')}</span>;
  } else {
    workButton = <button type="button" className="primary-btn" onClick={() => setWorking((current) => !current)}>
      {working ? t('work.hide') : startedAlready ? t('work.continue') : t('work.start')}
    </button>;
  }

  const missing = [
    !form.activity.trim() && t('table.activity'),
    !form.description.trim() && t('field.description'),
    !form.scheduledFor && t('monthly.dayOfWork')
  ].filter(Boolean);

  return <article className={`planned-activity${dead ? ' planned-activity-dead' : ''}`}>
    <header className="planned-head">
      <div>
        <strong>{item.activity}</strong>
        <small>{categoryLabel(item.category, t)} · {t(`form.priority${item.priority}`)}
          {item.deadline ? ` · ${t('monthly.dueBy')} ${formatWorkDay(item.deadline, language)}` : ''}</small>
      </div>
      {/* "Not started" where the journey would say "Approved". Beside a Start
          button, the reader is asking how far along the work is, not what the
          approval system did to it. */}
      <span className={`status-badge ${journeyTone(journey)}`}>{step.state || journeyLabel(journey, t)}</span>
    </header>
    {item.description && <p className="planned-description">{item.description}</p>}

    {/* The planned activity's own money: what it was given, how much of that is
        promised to the days below, what has actually gone, and what is left. */}
    <div className="planned-figures">
      <span><small>{t('monthly.approvedAllocation')}</small><strong>{formatUsd(item.approvedBudget)}</strong></span>
      <span><small>{t('monthly.givenToWork')}</small><strong>{formatUsd(item.committedToWork)}</strong></span>
      <span><small>{t('monthly.totalSpent')}</small><strong>{formatUsd(item.spent)}</strong></span>
      <span><small>{t('money.left')}</small>
        <strong className={item.remaining < 0 ? 'over-budget' : undefined}>{formatUsd(item.remaining)}</strong></span>
    </div>

    {/* The one button, and for the person the work belongs to it opens the work
        itself rather than sending them somewhere. It is the first thing under the
        money, because "what do I do with this?" is the question somebody opening
        the month is asking. */}
    <div className="planned-do">
      {workButton}
      {canAssign && !delegating && <button type="button" className="secondary-btn" onClick={() => setDelegating(true)}>
        {t('work.addDay')}
      </button>}
    </div>

    {/* The Director's own activity, opened for work, inside this card. */}
    {working && <Workspace
      activity={item}
      plan={plan}
      user={user}
      t={t}
      language={language}
      busy={busy}
      fetchJson={fetchJson}
      upload={upload}
      onOpenFile={onOpenFile}
      onChanged={onReload}
      onError={onError}
      onMessage={onMessage}
    />}

    {/* What the person doing it says about how far along it is. */}
    {(item.progress > 0 || startedAlready) && <div className="planned-progress">
      <div className="planned-progress-bar"><span style={{ width: `${item.progress}%` }} /></div>
      <small>{fill(t('work.percentDone'), { percent: item.progress })}</small>
    </div>}
    {item.daysWorked > 0 && <p className="planned-empty">
      {fill(t('work.daysSoFar'), { days: item.daysWorked })}
    </p>}

    {/* How far along it is, by the days finished underneath it. */}
    {item.workCount > 0 && <div className="planned-progress">
      <div className="planned-progress-bar"><span style={{ width: `${item.workProgress}%` }} /></div>
      <small>{fill(t('monthly.daysDone'), { done: item.workCompletedCount, total: item.workCount })}</small>
    </div>}

    {item.workCount > 0 ? <>
      <button type="button" className="text-btn planned-toggle" onClick={() => setOpen(!open)}>
        {open ? t('monthly.hideWork') : fill(t('work.showDays'), { count: item.workCount })}
      </button>
      {open && <div className="table-wrap"><table className="card-table">
        <thead><tr>
          <th>{t('table.activity')}</th><th>{t('monthly.dayOfWork')}</th><th>{t('field.whoDoesIt')}</th>
          <th>{t('monthly.approvedAllocation')}</th><th>{t('monthly.totalSpent')}</th>
          <th>{t('table.status')}</th><th>{t('evidence.payment')}</th><th>{t('table.actions')}</th>
        </tr></thead>
        <tbody>{item.work.map((day) => <tr key={day.id}>
          <td className="card-title-cell"><strong>{day.activity}</strong><small>{day.description}</small></td>
          <td data-label={t('monthly.dayOfWork')}><strong>{formatWorkDay(day.scheduledFor, language)}</strong></td>
          <td data-label={t('field.whoDoesIt')}>{day.assignedToName || <span className="muted-cell">{t('table.unassigned')}</span>}</td>
          <td data-label={t('monthly.approvedAllocation')}>{formatUsd(day.approvedBudget)}</td>
          <td data-label={t('monthly.totalSpent')}>{formatUsd(day.spent)}</td>
          <td data-label={t('table.status')}><span className={`status-badge ${journeyTone(activityJourney(day))}`}>
            {journeyLabel(activityJourney(day), t)}
          </span></td>
          <td data-label={t('evidence.payment')} className={day.expensesWithoutEvidence ? 'over-budget' : undefined}>
            {day.expenseCount ? `${day.expenseCount - day.expensesWithoutEvidence}/${day.expenseCount}` : '—'}
          </td>
          <td className="card-actions">
            <a className="text-btn" href={`#/activities/${encodeURIComponent(day.id)}`}>{t('action.open')}</a>
          </td>
        </tr>)}</tbody>
      </table></div>}
    </> : <p className="planned-empty">{canAssignWork && delegating ? t('monthly.noWorkYetAssign') : t('monthly.noWorkYet')}</p>}

    {/* The manager's form for giving a day of this work to somebody else, opened
        only when they ask for it. */}
    {canAssign && delegating && <form className="work-form" onSubmit={(event) => { event.preventDefault(); onAddWork(item, form); }}>
      <h4>{t('work.addDay')}</h4>
      <p className="field-hint">{t('work.addDayHint')}</p>
      <div className="form-grid">
        <label className="form-field form-field-wide"><span>{t('table.activity')}</span>
          <input required maxLength="200" placeholder={t('monthly.workPlaceholder')} value={form.activity}
            onChange={(event) => setForm({ ...form, activity: event.target.value })} />
        </label>
        <label className="form-field form-field-wide"><span>{t('field.description')}</span>
          <textarea required rows="2" placeholder={t('monthly.workDescriptionPlaceholder')} value={form.description}
            onChange={(event) => setForm({ ...form, description: event.target.value })} />
        </label>
        {/* The day it happens. The plan's month is the only month it can fall in,
            so the picker is held to it. */}
        <label className="form-field"><span>{t('monthly.dayOfWork')}</span>
          <input required type="date" min={`${plan.month}-01`} max={monthEnd(plan.month)} value={form.scheduledFor}
            onChange={(event) => setForm({ ...form, scheduledFor: event.target.value })} />
        </label>
        <label className="form-field"><span>{t('field.whoDoesIt')}</span>
          <select value={form.assignedTo} onChange={(event) => setForm({ ...form, assignedTo: event.target.value })}>
            <option value="">{t('work.myselfOption')}</option>
            {people.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select>
        </label>
        <label className="form-field"><span>{t('monthly.costOfDay')}</span>
          <input type="number" inputMode="decimal" min="0" step="0.01" value={form.budget}
            onChange={(event) => setForm({ ...form, budget: event.target.value })} />
          <small className="field-hint">{fill(t('monthly.leftToGiveOut'), { amount: formatUsd(item.uncommitted) })}</small>
        </label>
        <label className="form-field form-field-wide"><span>{t('field.notes')}</span>
          <input value={form.notes} onChange={(event) => setForm({ ...form, notes: event.target.value })} />
        </label>
        <label className="check-field">
          <input type="checkbox" checked={form.evidenceRequired}
            onChange={(event) => setForm({ ...form, evidenceRequired: event.target.checked })} />
          {t('monthly.evidenceNeeded')}
        </label>
      </div>
      <div className="form-submit-bar">
        {missing.length > 0 && <p className="form-missing">{t('form.stillNeeded')}: {missing.join(', ')}</p>}
        <button className="primary-btn" type="submit" disabled={busy || missing.length > 0}>{t('monthly.assignWork')}</button>
      </div>
    </form>}

    {/* The full record lives on the activities pages, which are the Director's. */}
    {user?.role === 'super-admin' && <a className="text-btn planned-open" href={`#/activities/${encodeURIComponent(item.id)}`}>{t('monthly.openFullRecord')}</a>}
    {step.done && canAssign && !delegating && <button type="button" className="secondary-btn" onClick={() => setDelegating(true)}>
      {t('work.addDay')}
    </button>}
  </article>;
}

// ---- the month in weeks --------------------------------------------------------
//
// The project manager breaks the month into calendar weeks (Monday to Sunday,
// shared/weeks.js) and asks the Director for each week's money, objective by
// objective. The Director approves (the amount asked, or less) or refuses with
// a reason. Once a month has any week planned, the money approved for a week is
// the limit on the costs recorded in it -- the server refuses the rest
// (WEEK_OVER_BUDGET) -- so this section says that in plain words.

const WEEK_TONES = { Pending: 'tone-waiting', Approved: 'tone-done', Refused: 'tone-stopped' };

function emptyWeekForm(objectives, week = null) {
  return {
    notes: week?.notes || '',
    lines: objectives.map((objective) => {
      const line = week?.items?.find((item) => item.objectiveId === objective.id);
      return {
        objectiveId: objective.id,
        targetQuantity: line?.targetQuantity === null || line?.targetQuantity === undefined ? '' : String(line.targetQuantity),
        amount: line ? String(line.amount) : '',
        notes: line?.notes || ''
      };
    })
  };
}

function WeekForm({ objectives, weeks, week, t, busy, onSave, onCancel }) {
  const [form, setForm] = useState(() => emptyWeekForm(objectives, week));
  const setLine = (index, field, value) => setForm({
    ...form, lines: form.lines.map((line, at) => (at === index ? { ...line, [field]: value } : line))
  });
  const total = form.lines.reduce((sum, line) => sum + (Number(line.amount) > 0 ? Math.round(Number(line.amount) * 100) : 0), 0) / 100;
  // What is still free to plan of each objective: its target less what the
  // other weeks already aim at. Said beside the box, so the refusal is rare.
  const plannedElsewhere = (objectiveId) => weeks
    .filter((other) => other.id !== week?.id)
    .flatMap((other) => other.items)
    .filter((item) => item.objectiveId === objectiveId && item.targetQuantity !== null)
    .reduce((sum, item) => sum + item.targetQuantity, 0);

  return <form className="decision-form week-form" onSubmit={(event) => {
    event.preventDefault();
    onSave({
      notes: form.notes.trim(),
      items: form.lines.filter((line) => line.targetQuantity !== '' || line.amount !== '' || line.notes.trim())
        .map((line) => ({ ...line, notes: line.notes.trim() }))
    });
  }}>
    <p className="field-hint">{t('week.formHint')}</p>
    {objectives.map((objective, index) => {
      const line = form.lines[index];
      const free = objective.targetQuantity === null ? null
        : Math.max(0, Math.round((objective.targetQuantity - plannedElsewhere(objective.id)) * 100) / 100);
      return <fieldset className="week-line" key={objective.id}>
        <legend>{objective.title}</legend>
        <div className="form-grid">
          {objective.targetQuantity !== null && <label className="form-field"><span>{fill(t('week.quantityIn'), { unit: objective.targetUnit })}</span>
            <input type="number" inputMode="decimal" min="0" step="0.01" value={line.targetQuantity}
              onChange={(event) => setLine(index, 'targetQuantity', event.target.value)} />
            <small className="field-hint">{fill(t('week.freeToPlan'), { amount: free, unit: objective.targetUnit })}</small>
          </label>}
          <label className="form-field"><span>{t('week.amount')} (USD)</span>
            <input type="number" inputMode="decimal" min="0" step="0.01" value={line.amount}
              onChange={(event) => setLine(index, 'amount', event.target.value)} />
          </label>
          <label className="form-field form-field-wide"><span>{t('week.lineNotes')}</span>
            <input maxLength="2000" value={line.notes} onChange={(event) => setLine(index, 'notes', event.target.value)} />
          </label>
        </div>
      </fieldset>;
    })}
    <label className="form-field form-field-wide"><span>{t('field.notes')}</span>
      <textarea rows="2" maxLength="4000" value={form.notes} onChange={(event) => setForm({ ...form, notes: event.target.value })} />
    </label>
    <p className="week-total"><strong>{t('week.totalAsked')}: {formatUsd(total)}</strong></p>
    <div className="form-submit-bar">
      <button className="secondary-btn" type="button" disabled={busy} onClick={onCancel}>{t('action.cancel')}</button>
      <button className="primary-btn" type="submit" disabled={busy}>{t('week.send')}</button>
    </div>
  </form>;
}

function WeeklyPlans({ plan, objectives, weeks = [], isDirector, canPlan, t, language, fetchJson, onReload, onError, onMessage }) {
  const dialog = useDialog();
  const [busy, run] = useBusy();
  // Which week's form is open: its Monday.
  const [editing, setEditing] = useState(null);
  const calendar = weeksOfMonth(plan.month);
  const byStart = new Map(weeks.map((week) => [week.weekStart, week]));
  const open = plan.status !== 'Closed';

  const save = (weekStart, existing, body) => run(async () => {
    try {
      await fetchJson(existing
        ? `/api/monthly-plans/${plan.id}/weeks/${existing.id}`
        : `/api/monthly-plans/${plan.id}/weeks`, {
        method: existing ? 'PUT' : 'POST',
        body: JSON.stringify({ ...body, weekStart })
      });
      setEditing(null);
      onMessage(t('week.sent'));
      await onReload();
    } catch (saveError) { onError(saveError.message); }
  });

  const remove = (week) => run(async () => {
    const confirmed = await dialog.confirm({
      title: t('week.remove'), message: t('week.removeConfirm'), confirmLabel: t('week.remove'), danger: true
    });
    if (!confirmed) return;
    try {
      await fetchJson(`/api/monthly-plans/${plan.id}/weeks/${week.id}`, { method: 'DELETE' });
      await onReload();
    } catch (removeError) { onError(removeError.message); }
  });

  const decide = (week, approve) => run(async () => {
    let body;
    if (approve) {
      const typed = await dialog.prompt({
        title: t('week.approveTitle'),
        message: fill(t('week.approvePrompt'), { amount: formatUsd(week.requestedAmount) }),
        label: `${t('week.amountToApprove')} (USD)`,
        initialValue: String(week.requestedAmount),
        required: true,
        confirmLabel: t('approval.approve')
      });
      if (typed === null) return;
      const amount = Number(String(typed).replace(/[,\s$]/g, ''));
      if (!Number.isFinite(amount) || amount < 0) { onError(t('week.badAmount')); return; }
      body = { approve: true, amount };
    } else {
      const note = await dialog.prompt({
        title: t('week.refuseTitle'),
        label: t('field.reason'),
        required: true,
        multiline: true,
        minLength: MIN_CORRECTION_NOTE,
        confirmLabel: t('week.refuse')
      });
      if (note === null) return;
      body = { approve: false, note };
    }
    try {
      await fetchJson(`/api/monthly-plans/${plan.id}/weeks/${week.id}/decision`, { method: 'POST', body: JSON.stringify(body) });
      onMessage(approve ? t('week.approved') : t('week.refused'));
      await onReload();
    } catch (decideError) { onError(decideError.message); }
  });

  return <section className="weekly-plans" id="weekly-plans">
    <h3 className="form-section-title">{t('week.title')}</h3>
    <p className="field-hint">{weeks.length ? t('week.limitHint') : canPlan ? t('week.introHint') : t('week.noneYet')}</p>
    <div className="week-list">{calendar.map((slot) => {
      const week = byStart.get(slot.start) || null;
      const label = fill(t('week.label'), {
        number: slot.number, from: formatDate(slot.from, language), to: formatDate(slot.to, language)
      });
      if (editing === slot.start) {
        return <div className="week-card editing" key={slot.start}>
          <strong>{label}</strong>
          <WeekForm objectives={objectives} weeks={weeks} week={week} t={t} busy={busy}
            onCancel={() => setEditing(null)} onSave={(body) => save(slot.start, week, body)} />
        </div>;
      }
      return <div className={`week-card${week ? '' : ' week-empty'}`} key={slot.start}>
        <div className="week-head">
          <strong>{label}</strong>
          {week ? <span className={`status-badge ${WEEK_TONES[week.status] || ''}`}>{t(`week.status.${week.status}`)}</span>
            : <span className="muted-cell">{t('week.notPlanned')}</span>}
        </div>
        {week && <>
          <ul className="week-lines">{week.items.map((item) => <li key={item.id}>
            <span>{item.title}</span>
            {item.targetQuantity !== null && <small>{fill(t('week.doneOfPlanned'), { done: item.done, planned: item.targetQuantity, unit: item.unit })}</small>}
            <small>{formatUsd(item.amount)}</small>
            {item.notes && <small className="justification">{item.notes}</small>}
          </li>)}</ul>
          {week.notes && <p className="detail-notes">{week.notes}</p>}
          <div className="detail-facts week-money">
            <Fact label={t('week.asked')} value={formatUsd(week.requestedAmount)} />
            <Fact label={t('week.approvedForWeek')} value={week.approvedAmount === null ? '—' : formatUsd(week.approvedAmount)} />
            <Fact label={t('week.spentThisWeek')} value={formatUsd(week.spent)} />
            <Fact label={t('week.leftThisWeek')} value={formatUsd(week.remaining)} />
          </div>
          {week.status === 'Refused' && week.decisionNote && <p className="next-step next-step-stopped">
            <strong>{t('week.refusedBecause')}</strong> <span>&ldquo;{week.decisionNote}&rdquo;</span>
          </p>}
          {week.status === 'Approved' && week.decisionNote && <p className="detail-notes admin-note">&ldquo;{week.decisionNote}&rdquo;</p>}
          {week.status === 'Pending' && week.approvedAmount !== null && <p className="field-hint">
            {fill(t('week.stillInForce'), { amount: formatUsd(week.approvedAmount) })}</p>}
        </>}
        <div className="button-row">
          {canPlan && open && <button className={week ? 'secondary-btn' : 'primary-btn'} type="button" disabled={busy}
            onClick={() => setEditing(slot.start)}>{week ? t('week.change') : t('week.plan')}</button>}
          {canPlan && open && week && week.approvedAmount === null && <button className="danger-btn outlined" type="button"
            disabled={busy} onClick={() => remove(week)}>{t('week.remove')}</button>}
          {isDirector && open && week?.status === 'Pending' && <>
            <button className="primary-btn" type="button" disabled={busy} onClick={() => decide(week, true)}>{t('approval.approve')}</button>
            <button className="danger-btn outlined" type="button" disabled={busy} onClick={() => decide(week, false)}>{t('week.refuse')}</button>
          </>}
        </div>
      </div>;
    })}</div>
  </section>;
}

// The mining form, on a mining month: Date, Buying cost, Selling cost,
// Operations cost, Taxes, Transportation, Profit, Remarks -- in that order, as
// the business keeps it. The Project Manager adds the records; the Director may
// correct or remove one and takes the Excel copy. Profit is never typed: it is
// worked out from the five amounts (shared/mining.js), here and on the server.
const EMPTY_MINING_FORM = { date: '', buyingCost: '', sellingCost: '', operationsCost: '', taxes: '', transportation: '', remarks: '' };

function MiningRecords({ plan, isDirector, canAdd, t, language, fetchJson, download, onError, onMessage }) {
  const dialog = useDialog();
  const [busy, run] = useBusy();
  const [data, setData] = useState({ records: [], totals: null });
  const [loaded, setLoaded] = useState(false);
  const [form, setForm] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const open = plan.status !== 'Closed' && plan.status !== 'Draft';
  const canChange = (canAdd || isDirector) && open;

  const load = useCallback(async () => {
    try {
      setData(await fetchJson(`/api/monthly-plans/${plan.id}/mining-records`));
    } catch (loadError) { onError(loadError.message); }
    finally { setLoaded(true); }
  }, [fetchJson, plan.id, onError]);
  useEffect(() => { load(); }, [load]);

  const startAdd = () => { setEditingId(null); setForm({ ...EMPTY_MINING_FORM, date: '' }); };
  const startEdit = (record) => {
    setEditingId(record.id);
    setForm({
      date: record.date, buyingCost: String(record.buyingCost), sellingCost: String(record.sellingCost),
      operationsCost: String(record.operationsCost), taxes: String(record.taxes),
      transportation: String(record.transportation), remarks: record.remarks
    });
  };

  const save = (event) => {
    event.preventDefault();
    run(async () => {
      try {
        const next = await fetchJson(editingId
          ? `/api/monthly-plans/${plan.id}/mining-records/${editingId}`
          : `/api/monthly-plans/${plan.id}/mining-records`, {
          method: editingId ? 'PUT' : 'POST',
          body: JSON.stringify(form)
        });
        setData(next);
        setForm(null);
        setEditingId(null);
        onMessage(t('mining.saved'));
      } catch (saveError) { onError(saveError.message); }
    });
  };

  const remove = (record) => run(async () => {
    const confirmed = await dialog.confirm({
      title: t('mining.remove'), message: t('mining.removeConfirm'), confirmLabel: t('mining.remove'), danger: true
    });
    if (!confirmed) return;
    try {
      setData(await fetchJson(`/api/monthly-plans/${plan.id}/mining-records/${record.id}`, { method: 'DELETE' }));
      onMessage(t('mining.removed'));
    } catch (removeError) { onError(removeError.message); }
  });

  const exportFile = () => run(async () => {
    try {
      const query = new URLSearchParams({ from: plan.month, to: plan.month, language });
      if (plan.projectId) query.set('projectId', plan.projectId);
      await download(`/api/reports/mining-records/export?${query}`, `mining-records-${plan.month}.xlsx`);
    } catch (exportError) { onError(exportError.message); }
  });

  const set = (field) => (event) => setForm({ ...form, [field]: event.target.value });
  const preview = form ? miningProfit(form) : 0;
  const money = (value) => <span className={value < 0 ? 'over-budget' : undefined}>{formatUsd(value)}</span>;
  const amountField = (field) => <label className="form-field" key={field}><span>{t(`mining.${field}`)}</span>
    <input type="number" inputMode="decimal" min="0" step="0.01" value={form[field]} onChange={set(field)} placeholder="0.00" />
  </label>;

  const { records, totals } = data;
  return <section className="mining-records">
    <div className="panel-header"><div>
      <h3 className="form-section-title">{t('mining.title')}</h3>
      <span className="field-hint">{t('mining.hint')}</span>
    </div>
    <div className="button-row">
      {canAdd && open && !form && <button className="primary-btn" type="button" disabled={busy} onClick={startAdd}>{t('mining.add')}</button>}
      {isDirector && download && records.length > 0 && <button className="secondary-btn" type="button" disabled={busy} onClick={exportFile}>{t('mining.export')}</button>}
    </div></div>

    {form && <form className="mining-form" onSubmit={save}>
      <label className="form-field"><span>{t('mining.date')}</span>
        <input type="date" required value={form.date} onChange={set('date')}
          min={`${plan.month}-01`} max={`${plan.month}-31`} />
      </label>
      {MINING_AMOUNT_FIELDS.map(amountField)}
      <div className="form-field"><span>{t('mining.profit')}</span><strong className="mining-profit-preview">{money(preview)}</strong></div>
      <label className="form-field mining-remarks"><span>{t('mining.remarks')}</span>
        <textarea rows="2" maxLength="4000" value={form.remarks} onChange={set('remarks')} />
      </label>
      <div className="button-row">
        <button className="primary-btn" type="submit" disabled={busy}>{t('mining.save')}</button>
        <button className="secondary-btn" type="button" disabled={busy} onClick={() => { setForm(null); setEditingId(null); }}>{t('action.cancel')}</button>
      </div>
    </form>}

    {!loaded ? <div className="loading-state"><span className="spinner" />{t('app.loading')}</div>
      : records.length === 0 ? <p className="muted-cell">{t('mining.none')}</p>
        : <div className="table-wrap"><table className="card-table mining-table">
          <thead><tr>
            <th>{t('mining.date')}</th><th>{t('mining.buyingCost')}</th><th>{t('mining.sellingCost')}</th>
            <th>{t('mining.operationsCost')}</th><th>{t('mining.taxes')}</th><th>{t('mining.transportation')}</th>
            <th>{t('mining.profit')}</th><th>{t('mining.remarks')}</th>
            {canChange && <th>{t('table.actions')}</th>}
          </tr></thead>
          <tbody>{records.map((record) => <tr key={record.id}>
            <td className="card-title-cell" data-label={t('mining.date')}>{formatDate(record.date, language)}</td>
            <td data-label={t('mining.buyingCost')}>{formatUsd(record.buyingCost)}</td>
            <td data-label={t('mining.sellingCost')}>{formatUsd(record.sellingCost)}</td>
            <td data-label={t('mining.operationsCost')}>{formatUsd(record.operationsCost)}</td>
            <td data-label={t('mining.taxes')}>{formatUsd(record.taxes)}</td>
            <td data-label={t('mining.transportation')}>{formatUsd(record.transportation)}</td>
            <td data-label={t('mining.profit')}>{money(record.profit)}</td>
            <td data-label={t('mining.remarks')}>{record.remarks || <span className="muted-cell">—</span>}</td>
            {canChange && <td className="card-actions">
              <button className="text-btn" type="button" disabled={busy} onClick={() => startEdit(record)}>{t('mining.edit')}</button>
              <button className="text-btn danger-text" type="button" disabled={busy} onClick={() => remove(record)}>{t('mining.remove')}</button>
            </td>}
          </tr>)}</tbody>
          {totals && <tfoot><tr className="mining-total">
            <td className="card-title-cell"><strong>{t('mining.total')}</strong></td>
            <td data-label={t('mining.buyingCost')}><strong>{formatUsd(totals.buyingCost)}</strong></td>
            <td data-label={t('mining.sellingCost')}><strong>{formatUsd(totals.sellingCost)}</strong></td>
            <td data-label={t('mining.operationsCost')}><strong>{formatUsd(totals.operationsCost)}</strong></td>
            <td data-label={t('mining.taxes')}><strong>{formatUsd(totals.taxes)}</strong></td>
            <td data-label={t('mining.transportation')}><strong>{formatUsd(totals.transportation)}</strong></td>
            <td data-label={t('mining.profit')}><strong>{money(totals.profit)}</strong></td>
            <td />
            {canChange && <td />}
          </tr></tfoot>}
        </table></div>}
  </section>;
}

function PlanDetail({
  detail, user, isDirector, language, t, busy, managers = [], projects = [], people = [], rate = null, activityForm, setActivityForm,
  workForms = {}, setWorkForms, onAddWork, onStartWork, onOpenActivity,
  onStartMonth, onReportDay, onRemoveDay, onCorrectDay, onUploadDayProof,
  fetchJson, upload, download = null, onOpenFile, onReload, onError, onMessage,
  onAddActivity, onConfirm, onReopen, onSubmitReport, onDecideReport, onRequestChange, onClose, onAttach, onUpdatePlan,
  offPlanActivities = []
}) {
  const { plan, activities, report } = detail;
  // The month's change history is the Director's to read. A manager works the
  // month; nothing is dropped -- the full history stays in the database and in
  // the Director's view of this page.
  const history = isDirector ? detail.history || [] : [];
  const [explanations, setExplanations] = useState({
    unusedBalanceExplanation: '', budgetDifferenceExplanation: ''
  });
  const planSettings = (source) => ({
    managerId: source.managerId ? String(source.managerId) : '',
    projectId: source.projectId || '',
    notes: source.notes || '',
    category: source.category || '',
    objective: source.objective || '',
    approvedBudget: String(source.approvedBudget ?? ''),
    targetQuantity: source.targetQuantity === null || source.targetQuantity === undefined ? '' : String(source.targetQuantity),
    targetUnit: source.targetUnit || '',
    expectedOutput: source.expectedOutput || ''
  });
  const [settings, setSettings] = useState(() => planSettings(plan));

  // Re-read after a save, so the form shows what was actually stored.
  useEffect(() => {
    setSettings(planSettings(plan));
  }, [plan.managerId, plan.projectId, plan.notes, plan.category, plan.objective, plan.approvedBudget,
    plan.targetQuantity, plan.targetUnit, plan.expectedOutput]);

  const isPlanManager = !isDirector && plan.managerId === user.id;
  const open = plan.status !== 'Closed';
  // The manager the month was given to assigns its work, once the Director has
  // confirmed the plan and the budget it runs on. The Director can do it too --
  // covering for a manager is part of running the month.
  const canAssignWork = open && ['Confirmed', 'In Progress'].includes(plan.status) && (isDirector || isPlanManager);
  // The month's Project Manager works it: the manager named on it, or else the
  // manager of the project it is filed under -- the same rule the server checks
  // (shared/planRoles.js). A month under no project has no Project Manager.
  //
  // The Director is deliberately NOT included: they read the month, they do not
  // record days in it. Neither is the General Manager, a team member or another
  // manager of the operation, so nobody is shown a form the server turns down.
  const canWorkMonth = isPlanProjectManager(user, plan);
  // Who a day's work can be handed to: this operation's managers and its team
  // members. Somebody covering every operation belongs in every list. Falling
  // back to the managers list keeps the form usable if /api/people failed.
  const workPeople = (people.length ? people : managers)
    .filter((person) => worksIn(person, plan.operation));
  const operationManagers = managers.filter((manager) => worksIn(manager, plan.operation) || manager.id === plan.managerId);
  // The projects this month can be filed under: its own operation's.
  const operationProjects = projects.filter((project) => project.sector === plan.operation || project.id === plan.projectId);
  // The Director reviews the whole month. A manager is shown the activities that
  // were planned for THEM -- another manager's work in the same operation is
  // theirs to read on the register, not to record progress against here.
  const visible = isDirector ? activities : activities.filter((item) => Number(item.assignedTo) === Number(user.id));

  const settingsChanges = {};
  if ((settings.managerId || '') !== (plan.managerId ? String(plan.managerId) : '')) settingsChanges.managerId = settings.managerId ? Number(settings.managerId) : null;
  if ((settings.projectId || '') !== (plan.projectId || '')) settingsChanges.projectId = settings.projectId || null;
  if (settings.notes.trim() !== (plan.notes || '')) settingsChanges.notes = settings.notes.trim();
  if (settings.category !== (plan.category || '')) settingsChanges.category = settings.category;
  if (settings.objective.trim() !== (plan.objective || '')) settingsChanges.objective = settings.objective.trim();
  if (settings.approvedBudget !== String(plan.approvedBudget ?? '')) {
    settingsChanges.approvedBudget = settings.approvedBudget === '' ? 0 : Number(settings.approvedBudget);
  }
  const plannedTarget = plan.targetQuantity === null || plan.targetQuantity === undefined ? '' : String(plan.targetQuantity);
  if (settings.targetQuantity !== plannedTarget) {
    settingsChanges.targetQuantity = settings.targetQuantity === '' ? null : Number(settings.targetQuantity);
    settingsChanges.targetUnit = settings.targetUnit;
  }
  if (settings.targetUnit !== (plan.targetUnit || '')) settingsChanges.targetUnit = settings.targetUnit;
  if (settings.expectedOutput.trim() !== (plan.expectedOutput || '')) settingsChanges.expectedOutput = settings.expectedOutput.trim();
  const hasSettingsChanges = Object.keys(settingsChanges).length > 0;

  return <section className="panel detail-panel">
    <div className="panel-header">
      <div>
        <span className="eyebrow">{operationName(plan.operation, language).toUpperCase()}</span>
        <h2>{monthLabel(plan.month, language)}</h2>
        <span>
          {t('monthly.responsibleManager')}: {plan.managerName || '—'}
          {/* Who handed the month over, and when: the manager's "assigned by". */}
          {plan.assignedByName && plan.assignedAt
            ? ` · ${fill(t('plan.assignedBy'), { name: plan.assignedByName, date: new Date(plan.assignedAt).toLocaleDateString(dateLocale(language), DATE_STYLE) })}`
            : plan.confirmedByName ? ` · ${t('monthly.planStatus.Confirmed')}: ${plan.confirmedByName}` : ''}
        </span>
        <span>{t('monthly.project')}: {plan.projectName || '—'}</span>
      </div>
      <button className="text-btn hide-on-sheet" type="button" onClick={onClose}>{t('action.close')}</button>
    </div>

    {/* A month filed under no project has no Project Manager: nobody can plan
        its weeks or record its days until the Director chooses the project. */}
    {!plan.projectId && open && <div className="empty-state load-issue">
      <strong>{t('monthly.noProjectTitle')}</strong>
      <span>{isDirector ? t('monthly.noProjectDirector') : t('monthly.noProjectManager')}</span>
    </div>}

    {/* What the month is, before any figure about it: the objective the Director
        wrote, which is the work itself and not a heading over a list of tasks. */}
    {plan.objectiveText && <p className="plan-objective">{plan.objectiveText}</p>}
    {plan.expectedOutput && <p className="detail-notes"><strong>{t('plan.expectedOutput')}:</strong> {plan.expectedOutput}</p>}

    {/* THE MANAGER'S VIEW OF THE MONTH (section 4 of the brief): status, the
        dates, the budget they were given, who gave it -- and nothing the
        Director uses to run the organisation. The twelve-figure grid below is
        the Director's: committed, free to plan, work done, expenses without
        evidence are the review, not the job. */}
    {/* The one thing a manager comes here to do, first and large: write down
        today's work. It jumps to the form (or to Start, on a month not begun)
        further down, below the month's objectives. */}
    {canWorkMonth && open && <button type="button" className="primary-btn big-action plan-write-today" onClick={() => {
      const target = document.getElementById('day-form') || document.querySelector('.month-start, .month-submit');
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      target?.querySelector('input, textarea, select, button')?.focus({ preventScroll: true });
    }}><ActionIcon name="write" />{t('plan.writeToday')}</button>}

    {!isDirector && <div className="detail-facts manager-facts">
      <Fact label={t('table.status')} value={<span className={`status-badge ${planTone(plan.status)}`}>{t(`monthly.planStatus.${plan.status}`)}</span>} />
      <Fact label={t('monthly.month')} value={fill(t('plan.period'), {
        start: formatDate(`${plan.month}-01`, language), end: formatDate(monthEnd(plan.month), language)
      })} />
      {plan.overallProgress !== null && plan.overallProgress !== undefined
        && <Fact label={t('plan.overallProgress')} value={`${plan.overallProgress}%`} />}
    </div>}

    {/* The month's money, the same three cards for every reader. */}
    <BudgetCards approved={plan.approvedBudget} spent={plan.totalSpent} t={t} />

    {/* The month's work at a glance, for the Director. The money is the three
        cards above and only those; what has been given out to planned
        activities is said once, in words, where activities are added. */}
    {isDirector && <div className="detail-facts">
      <Fact label={t('table.status')} value={<span className={`status-badge ${planTone(plan.status)}`}>{t(`monthly.planStatus.${plan.status}`)}</span>} />
      {plan.targetQuantity !== null && <>
        <Fact label={t('plan.target')} value={`${plan.targetQuantity} ${plan.targetUnit}`} />
        <Fact label={t('plan.completed')} value={`${plan.quantityDone} ${plan.targetUnit}`} />
        <Fact label={t('plan.remainingWork')} value={`${plan.quantityRemaining} ${plan.targetUnit}`} />
        <Fact label={t('plan.progress')} value={`${plan.progressPercent}%`} />
      </>}
      <Fact label={t('plan.daysWorked')} value={plan.daysWorked || 0} />
      <Fact label={t('review.completedActivities')} value={`${plan.completedCount}/${plan.activityCount}`} />
      <Fact label={t('monthly.workDone')}
        value={plan.workCount ? `${plan.workCompletedCount}/${plan.workCount}` : '—'} />
      <Fact label={t('review.expensesWithoutEvidence')} value={plan.expensesWithoutEvidence} />
    </div>}

    {/* The Director's words to the manager, under one heading, where the manager
        looks first. The same two fields the Director types as "notes" and
        "objectives" on the create and settings forms. */}
    {!isDirector && (plan.notes || plan.objective) && <div className="plan-instructions">
      <strong>{t('plan.instructions')}</strong>
      {plan.objective && <p>{plan.objective}</p>}
      {plan.notes && <p>{plan.notes}</p>}
    </div>}

    {/* The manager cannot edit the targets. What they can do is ask, on the
        record, and the Director is told. */}
    {canWorkMonth && open && onRequestChange && <div className="button-row plan-request-change">
      <button type="button" className="secondary-btn" disabled={busy} onClick={() => onRequestChange(plan)}>{t('plan.requestChange')}</button>
    </div>}
    {/* A month with no activities on it is a heading and a budget: the manager
        opening it has nothing to do and no way to know why. Said here, where the
        Director is looking, instead of leaving them to find the form below. */}
    {/* Only for a month with nothing in it at all: a month run by its
        objectives has its work, and was told it had none. */}
    {isDirector && open && !activities.length && !(detail.objectives || []).length && <p className="next-step next-step-action plan-next">
      <strong>{t('monthly.nextAddActivities')}</strong>
      <span>{t('monthly.nextAddActivitiesText')}</span>
    </p>}
    {isDirector && open && activities.length > 0 && plan.status === 'Draft' && <p className="next-step next-step-action plan-next">
      <strong>{t('monthly.nextConfirm')}</strong>
      <span>{t('monthly.nextConfirmText')}</span>
    </p>}
    {plan.targetQuantity !== null && <div className="planned-progress plan-progress">
      <div className="planned-progress-bar"><span style={{ width: `${plan.progressPercent}%` }} /></div>
      <small>{fill(t('plan.doneOfTarget'), {
        done: plan.quantityDone, target: plan.targetQuantity, unit: plan.targetUnit, percent: plan.progressPercent
      })}</small>
    </div>}
    {plan.category && <p className="detail-notes"><strong>{t('monthly.businessCategory')}:</strong> {categoryLabel(plan.category, t)}</p>}
    {isDirector && plan.objective && <p className="detail-notes"><strong>{t('monthly.objectives')}:</strong> {plan.objective}</p>}
    {isDirector && plan.notes && <p className="detail-notes">{plan.notes}</p>}

    {/* The month in weeks: the project manager plans each week from the
        month's objectives and asks for its money; the Director decides it. */}
    {(detail.objectives || []).length > 0 && plan.status !== 'Draft' && <WeeklyPlans
      plan={plan}
      objectives={detail.objectives || []}
      weeks={detail.weeks || []}
      isDirector={isDirector}
      canPlan={canWorkMonth && !['Submitted', 'Accepted'].includes(report?.status)}
      t={t}
      language={language}
      fetchJson={fetchJson}
      onReload={onReload}
      onError={onError}
      onMessage={onMessage}
    />}

    {/* A mining month's buying, selling and costs, record by record. */}
    {plan.operation === 'mining' && plan.status !== 'Draft' && <MiningRecords
      plan={plan}
      isDirector={isDirector}
      canAdd={canWorkMonth && !isDirector}
      t={t}
      language={language}
      fetchJson={fetchJson}
      download={download}
      onError={onError}
      onMessage={onMessage}
    />}

    {/* The month, opened for work. This is the main thing on the page now: the
        manager starts it here and reports each day here, without leaving. */}
    <MonthWorkspace
      plan={plan}
      objectives={detail.objectives || []}
      reports={detail.dailyReports || []}
      t={t}
      language={language}
      busy={busy}
      canWork={canWorkMonth}
      onStart={onStartMonth}
      onReport={onReportDay}
      onRemoveReport={isDirector ? onRemoveDay : null}
      onCorrectReport={isDirector ? null : onCorrectDay}
      userId={user?.id}
      reportStatus={report?.status || null}
      onUploadProof={onUploadDayProof}
      onOpenFile={onOpenFile}
    />

    {/* The month's own report, compiled by the system from the days recorded.
        Section 19: the Director reads what was achieved without asking anybody
        to assemble it, and without typing a figure into it. */}
    {plan.objectiveCount > 0 && <MonthReport planId={plan.id} t={t} fetchJson={fetchJson} onError={onError} />}

    {/* Activities are optional extra structure for a month that needs it -- the
        Director breaking a large month into named pieces. Most months are one
        objective and a run of daily reports, so this is folded away. */}
    {(visible.length > 0 || isDirector) && <details className="form-more plan-activities">
      <summary>{fill(t('plan.activitiesToggle'), { count: visible.length })}</summary>
    {/* What the Director set for the month, and under each one the days of work
        the manager assigned to finish it. The two levels used to be one flat
        table, which is why a planned activity looked untouched however much work
        was going on inside it. */}
    <h3 className="form-section-title">{isDirector ? t('monthly.plannedActivities') : t('work.plannedForYou')}</h3>
    {visible.length ? <div className="planned-list">{visible.map((item) => <PlannedActivity
      key={item.id}
      item={item}
      plan={plan}
      user={user}
      t={t}
      language={language}
      busy={busy}
      people={workPeople}
      canAssignWork={canAssignWork}
      form={workForms[item.id] || emptyWork}
      setForm={(next) => setWorkForms({ ...workForms, [item.id]: next })}
      onAddWork={onAddWork}
      onStart={onStartWork}
      onOpen={onOpenActivity}
      isMine={isDirector || Number(item.assignedTo) === Number(user.id)}
      fetchJson={fetchJson}
      upload={upload}
      onOpenFile={onOpenFile}
      onReload={onReload}
      onError={onError}
      onMessage={onMessage}
    />)}</div> : <div className="empty-state">
      <strong>{isDirector ? t('monthly.noActivitiesInPlan') : t('work.nonePlannedForYou')}</strong>
      <span>{isDirector ? t('monthly.noActivitiesHint')
        : plan.status === 'Draft' ? t('work.monthStillDraft') : t('work.nonePlannedForYouHint')}</span>
    </div>}
    </details>}

    {/* Not a fourth card: one sentence for the Director adding activities,
        saying how much of the approved budget is already given out, because
        the ceiling refuses anything past it. */}
    {activities.length > 0 && isDirector && plan.approvedBudget > 0 && <p className="field-hint">
      {fill(t('budget.givenOut'), { given: formatUsd(plan.committedBudget), free: formatUsd(plan.uncommittedBudget) })}
    </p>}
    {/* The month adds up records agreed at different times, so the local
        currencies are at the rate set today rather than any one record's --
        and only when a rate has actually been set (rate.id). */}
    {activities.length > 0 && plan.approvedBudget > 0 && rate?.id && rate.rwfPerUsd > 0 && <p className="field-hint">
      {t('money.todayRate')}: {t('budget.approved')} {formatLocal(plan.approvedBudget * rate.rwfPerUsd, 'RWF')}
      {rate.cdfPerUsd > 0 && <>{' · '}{formatLocal(plan.approvedBudget * rate.cdfPerUsd, 'CDF')}</>}
    </p>}

    {/* Section 2: the Director confirms the plan, which records the allocation
        and nothing else. The wording on the button says so. */}
    {isDirector && plan.status === 'Draft' && <div className="visibility-control">
      <div>
        <span className="eyebrow">{t('monthly.totalToGive')}</span>
        <strong>{formatUsd(plan.approvedBudget)}</strong>
        <small>{t('monthly.confirmHint')}</small>
      </div>
      <button className="primary-btn" type="button" disabled={busy || !activities.length || !plan.managerId}
        onClick={() => onConfirm(plan)}>{t('monthly.confirmPlan')}</button>
    </div>}
    {/* Reopening is for a CLOSED month. On a live one the same route sent the
        plan back to Draft, which locked the manager out of their own month
        with nothing on screen to say why -- a dead end, so the button is not
        offered there. */}
    {isDirector && plan.status === 'Closed' && <div className="button-row">
      <button className="secondary-btn" type="button" disabled={busy} onClick={() => onReopen(plan)}>{t('monthly.reopen')}</button>
    </div>}

    {/* Section 10: who runs the month, and what the Director noted about it. */}
    {/* The Director's tools on an open month -- change who runs it, add a
        planned activity, fold in approved work -- each folded under its own
        name, so the month reads as the month and not as four forms. */}
    {isDirector && open && <details className="form-more plan-tool">
      <summary>{t('monthly.planSettings')}</summary>
      <form className="decision-form" onSubmit={(event) => {
      event.preventDefault();
      if (hasSettingsChanges) onUpdatePlan(plan, settingsChanges);
    }}>
      <div className="form-grid">
        <label className="form-field"><span>{t('monthly.responsibleManager')}</span>
          <select value={settings.managerId} onChange={(event) => setSettings({ ...settings, managerId: event.target.value })}>
            <option value="">{t('form.selectManager')}</option>
            {operationManagers.map((manager) => <option key={manager.id} value={manager.id}>{manager.name}</option>)}
          </select>
        </label>
        <label className="form-field"><span>{t('monthly.project')}</span>
          <select value={settings.projectId} onChange={(event) => setSettings({ ...settings, projectId: event.target.value })}>
            <option value="">{t('monthly.chooseProject')}</option>
            {operationProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        {/* The budget for the month. Changing it once the month is running asks
            for a reason, which the handler collects. */}
        <label className="form-field"><span>{t('monthly.budgetYouApprove')}</span>
          <input type="number" inputMode="decimal" min="0" step="0.01" value={settings.approvedBudget}
            onChange={(event) => setSettings({ ...settings, approvedBudget: event.target.value })} />
          <small className="field-hint">{fill(t('monthly.committedSoFar'), { amount: formatUsd(plan.committedBudget) })}</small>
        </label>
        <label className="form-field"><span>{t('monthly.businessCategory')}</span>
          <select value={settings.category} onChange={(event) => setSettings({ ...settings, category: event.target.value })}>
            <option value="">{t('form.selectCategory')}</option>
            {categoriesForOperation(plan.operation).map((category) =>
              <option key={category} value={category}>{categoryLabel(category, t)}</option>)}
          </select>
        </label>
        <label className="form-field form-field-wide"><span>{t('monthly.objectives')}</span>
          <textarea rows="2" value={settings.objective} onChange={(event) => setSettings({ ...settings, objective: event.target.value })} />
        </label>
        <label className="form-field"><span>{t('plan.target')}</span>
          <input type="number" inputMode="decimal" min="0" step="0.01" value={settings.targetQuantity}
            onChange={(event) => setSettings({ ...settings, targetQuantity: event.target.value })} />
        </label>
        <label className="form-field"><span>{t('plan.targetUnit')}</span>
          <input list="plan-units-edit" maxLength="40" value={settings.targetUnit}
            onChange={(event) => setSettings({ ...settings, targetUnit: event.target.value })} />
          <datalist id="plan-units-edit">{UNIT_SUGGESTIONS.map((unit) => <option key={unit} value={unit} />)}</datalist>
        </label>
        <label className="form-field form-field-wide"><span>{t('plan.expectedOutput')}</span>
          <input value={settings.expectedOutput}
            onChange={(event) => setSettings({ ...settings, expectedOutput: event.target.value })} />
        </label>
        <label className="form-field form-field-wide"><span>{t('field.notes')}</span>
          <textarea rows="2" value={settings.notes} onChange={(event) => setSettings({ ...settings, notes: event.target.value })} />
        </label>
      </div>
      {settingsChanges.managerId !== undefined && <p className="decision-hint">{t('monthly.managerChangeHint')}</p>}
      <div className="form-submit-bar"><button className="secondary-btn" type="submit" disabled={busy || !hasSettingsChanges}>{t('movement.saveChanges')}</button></div>
    </form></details>}

    {/* Section 1: the Director builds the month's activities. */}
    {isDirector && open && <details className="form-more plan-tool">
      <summary>{t('monthly.addActivity')}</summary>
      <form className="decision-form" onSubmit={onAddActivity}>
      <div className="form-grid">
        <label className="form-field"><span>{t('field.activity')}</span>
          <input required maxLength="200" value={activityForm.activity} onChange={(event) => setActivityForm({ ...activityForm, activity: event.target.value })} />
        </label>
        <label className="form-field"><span>{t('field.category')}</span>
          <select required value={activityForm.category} onChange={(event) => setActivityForm({ ...activityForm, category: event.target.value })}>
            <option value="">{t('form.selectCategory')}</option>
            {categoriesForOperation(plan.operation).map((category) =>
              <option key={category} value={category}>{categoryLabel(category, t)}</option>)}
          </select>
        </label>
        <label className="form-field"><span>{t('monthly.approvedAllocation')} (USD)</span>
          <input required type="number" inputMode="decimal" min="0" step="0.01" value={activityForm.approvedBudget}
            onChange={(event) => setActivityForm({ ...activityForm, approvedBudget: event.target.value })} />
        </label>
        <label className="form-field"><span>{t('field.priority')}</span>
          <select value={activityForm.priority} onChange={(event) => setActivityForm({ ...activityForm, priority: event.target.value })}>
            {PRIORITIES.map((priority) => <option key={priority} value={priority}>{t(`form.priority${priority}`)}</option>)}
          </select>
        </label>
        <label className="form-field"><span>{t('monthly.expectedCompletion')}</span>
          <input type="date" value={activityForm.deadline} onChange={(event) => setActivityForm({ ...activityForm, deadline: event.target.value })} />
        </label>
        {/* Required: the manager breaks this into days of work and the person
            doing them reads it. A title on its own tells neither of them
            anything, and it was the field people were skipping. */}
        <label className="form-field form-field-wide"><span>{t('field.description')}</span>
          <textarea required rows="2" placeholder={t('form.whatWorkInvolves')} value={activityForm.description}
            onChange={(event) => setActivityForm({ ...activityForm, description: event.target.value })} />
        </label>
        <label className="form-field form-field-wide"><span>{t('review.adminNote')}</span>
          <input value={activityForm.adminNote} onChange={(event) => setActivityForm({ ...activityForm, adminNote: event.target.value })} />
        </label>
      </div>
      <p className="field-hint">{fill(t('monthly.freeToPlan'), { amount: formatUsd(plan.uncommittedBudget) })}</p>
      <div className="form-submit-bar"><button className="primary-btn" type="submit" disabled={busy}>{t('monthly.addActivity')}</button></div>
    </form></details>}

    {/* Section 4: approved work the Director may fold into this month. */}
    {isDirector && open && offPlanActivities.length > 0 && <details className="form-more plan-tool">
      <summary>{fill(t('monthly.attachActivityCount'), { count: offPlanActivities.length })}</summary>
      <p className="detail-notes muted-cell">{t('monthly.offPlanHint')}</p>
      <div className="table-wrap"><table className="card-table">
        <thead><tr>
          <th>{t('table.activity')}</th><th>{t('table.createdBy')}</th>
          <th>{t('monthly.approvedAllocation')}</th><th>{t('table.actions')}</th>
        </tr></thead>
        <tbody>{offPlanActivities.map((item) => <tr key={item.id}>
          <td className="card-title-cell"><strong>{item.activity}</strong><small>{categoryLabel(item.category, t)}</small></td>
          <td data-label={t('table.createdBy')}>{item.createdByName || '—'}</td>
          <td data-label={t('monthly.approvedAllocation')}>{formatUsd(item.approvedBudget ?? item.requestedBudget)}</td>
          <td className="card-actions"><button className="secondary-btn compact" type="button" disabled={busy} onClick={() => onAttach(plan, item)}>
            {t('monthly.attachActivity')}
          </button></td>
        </tr>)}</tbody>
      </table></div>
    </details>}

    {/* Section 11: the manager's account of the month. */}
    <h3 className="form-section-title">{t('monthend.title')}</h3>
    {/* Where the submission stands, said first and plainly: waiting, approved,
        or returned with the reason the manager has to act on. */}
    {report?.status === 'Submitted' && <p className="next-step next-step-waiting month-state">
      <strong>{t('monthend.waitingReview')}</strong>
    </p>}
    {report?.status === 'Accepted' && <p className="next-step next-step-done month-state">
      <strong>{t('monthend.acceptedTitle')}</strong>
    </p>}
    {report?.status === 'Returned' && <div className="next-step next-step-stopped month-state">
      <div className="next-step-text">
        <strong>{t('monthend.returnedTitle')}</strong>
        <p className="admin-note">&ldquo;{report.reviewNote}&rdquo;</p>
        {canWorkMonth && <p>{t('monthend.returnedHint')}</p>}
      </div>
    </div>}
    {report ? <>
      <div className="detail-facts">
        <Fact label={t('table.status')} value={<span className={`status-badge ${report.status === 'Accepted' ? 'tone-done' : report.status === 'Returned' ? 'tone-stopped' : 'tone-waiting'}`}>
          {t(`monthend.status.${report.status}`)}
        </span>} />
        <Fact label={t('monthly.approvedAllocation')} value={formatUsd(report.approvedBudget)} />
        <Fact label={t('monthly.totalSpent')} value={formatUsd(report.totalSpent)} />
        <Fact label={t('review.completedActivities')} value={report.completedActivities} />
        <Fact label={t('review.pendingActivities')} value={report.incompleteActivities} />
        <Fact label={t('evidence.payment')} value={report.paymentEvidenceCount} />
        <Fact label={t('evidence.activity')} value={report.activityEvidenceCount} />
      </div>
      {report.unusedBalanceExplanation && <p className="detail-notes">
        <strong>{t('monthend.unusedBalance')}:</strong> {report.unusedBalanceExplanation}
      </p>}
      {report.budgetDifferenceExplanation && <p className="detail-notes">
        <strong>{t('monthend.budgetDifference')}:</strong> {report.budgetDifferenceExplanation}
      </p>}
      {report.reviewNote && report.status !== 'Returned' && <p className="detail-notes admin-note">&ldquo;{report.reviewNote}&rdquo;</p>}
      {/* The Director's decision (section 8): approve, or return with a reason
          -- the reason is asked for in the dialog and is required. */}
      {isDirector && report.status === 'Submitted' && plan.status !== 'Closed' && <div className="next-step next-step-action">
        <div className="next-step-text">
          <strong>{t('monthend.reviewTitle')}</strong>
          <p>{t('monthend.reviewHint')}</p>
        </div>
        <div className="next-step-actions">
          <button className="primary-btn" type="button" disabled={busy} onClick={() => onDecideReport(plan, 'Accepted')}>{t('approval.approve')}</button>
          <button className="danger-btn outlined" type="button" disabled={busy} onClick={() => onDecideReport(plan, 'Returned')}>{t('monthend.returnForCorrection')}</button>
        </div>
      </div>}
    </> : <p className="detail-notes muted-cell">{t('monthend.notSubmitted')}</p>}

    {/* SUBMIT FOR REVIEW (section 7). Shown to whoever may work the month, on a
        month that is live -- Active, In progress or Completed -- and whose
        report is not already with the Director or accepted. It used to appear
        only while the plan was still 'Confirmed', and pressing Start work or
        saving one day moved the plan on, so a manager who had done the month
        could never hand it in. */}
    {canWorkMonth && ['Confirmed', 'In Progress', 'Completed'].includes(plan.status) && (!report || report.status === 'Returned') && <form
      className="decision-form month-submit"
      onSubmit={(event) => {
        event.preventDefault();
        Promise.resolve(onSubmitReport(plan, explanations)).then((filed) => {
          if (filed) setExplanations({ unusedBalanceExplanation: '', budgetDifferenceExplanation: '' });
        });
      }}
    >
      <h4 className="form-section-title">{t('monthend.submitTitle')}</h4>
      <p className="field-hint">{t('monthend.submitHint')}</p>
      <div className="form-grid">
        <label className="form-field form-field-wide"><span>{t('monthend.unusedBalance')}</span>
          <textarea rows="2" value={explanations.unusedBalanceExplanation}
            onChange={(event) => setExplanations({ ...explanations, unusedBalanceExplanation: event.target.value })} />
        </label>
        <label className="form-field form-field-wide"><span>{t('monthend.budgetDifference')}</span>
          <textarea rows="2" value={explanations.budgetDifferenceExplanation}
            onChange={(event) => setExplanations({ ...explanations, budgetDifferenceExplanation: event.target.value })} />
        </label>
      </div>
      <div className="form-submit-bar"><button className="primary-btn" type="submit" disabled={busy}>{t('monthend.submit')}</button></div>
    </form>}

    {isDirector && <details className="form-more plan-tool">
      <summary>{fill(t('monthly.planHistoryCount'), { count: history.length })}</summary>
    {history.length ? <ul className="history-list">{history.map((entry) => <li key={entry.id}>
      <strong>{trailActionLabel(entry.action, t)}</strong>
      {entry.field && <span> {planTrailValue(entry.field, entry.oldValue, t)} &rarr; {planTrailValue(entry.field, entry.newValue, t)}</span>}
      <small>{entry.actorName} · {formatDateTime(entry.createdAt, language)}</small>
      {entry.note && <small className="justification">{entry.note}</small>}
    </li>)}</ul> : <div className="empty-state"><strong>{t('empty.noHistory')}</strong><span>{t('empty.noHistoryHint')}</span></div>}
    </details>}
  </section>;
}

