// The WhatsApp message templates PMS sends, and which notice uses which.
//
// WhatsApp lets a business START a conversation only with a template Meta has
// approved, so every message PMS sends is one of these. They are created by
// hand in Meta's WhatsApp Manager from the definitions below (docs/whatsapp-
// setup.md walks through it); nothing here assumes Meta approved them. Until
// it has, Meta answers 132001 ("template does not exist") and the delivery is
// recorded as failed with that code -- visible to the Director, never retried.
//
// WHAT THEY SAY. Like a push and an email, nothing but the kind of thing that
// is waiting: no amount, no name, no project, no reason. WhatsApp is read on a
// locked phone and in shared chats. The verification code is the one variable.
//
// LANGUAGES. A template is approved per language. WHATSAPP_TEMPLATE_LANGUAGES
// lists the ones approved (default: en); a reader whose language is not in it
// gets English rather than a refusal.

export const VERIFICATION_TEMPLATE = 'pms_verification_code';

// Meta's language codes for the app's four languages.
export const META_LANGUAGE = { en: 'en', fr: 'fr', sw: 'sw', rw: 'rw_RW' };

// Every kind WhatsApp may carry (WHATSAPP_KINDS in shared/notificationRules.js)
// has exactly one template; tests/whatsapp.test.mjs fails on a gap.
export const TEMPLATE_FOR_KIND = {
  approval_requested: 'pms_approval_request',
  budget_change_requested: 'pms_approval_request',
  boutique_approval_requested: 'pms_approval_request',
  farm_expense_submitted: 'pms_approval_request',
  week_requested: 'pms_weekly_plan_request',
  farm_issue_urgent: 'pms_urgent_problem',
  week_decided: 'pms_action_required',
  budget_change_decided: 'pms_action_required',
  daily_summary: 'pms_daily_progress'
};

// The values a template fills in, in order, from the notice's params. Counts
// only -- never a name, an amount or a project.
export const TEMPLATE_PARAMS = {
  pms_daily_progress: (params) => [String(Number(params.recorded) || 0), String(Number(params.plans) || 0)]
};

// What to type into WhatsApp Manager for each template. The button opens the
// app; its address is fixed when the template is created (use APP_URL).
export const TEMPLATE_DEFINITIONS = [
  {
    name: VERIFICATION_TEMPLATE,
    category: 'AUTHENTICATION',
    note: 'Meta writes the text of an authentication template itself ("{{1}} is your verification code."). Choose: Copy code button, add the security recommendation, code expires in 15 minutes.',
    body: null,
    button: { type: 'COPY_CODE' }
  },
  {
    name: 'pms_action_required',
    category: 'UTILITY',
    body: {
      en: 'GISUMA PMS: something in your work needs your attention. Open the app to see it.',
      fr: 'GISUMA PMS : un élément de votre travail demande votre attention. Ouvrez l’application pour le voir.',
      sw: 'GISUMA PMS: kuna jambo katika kazi yako linalohitaji umakini wako. Fungua programu ulione.',
      rw: 'GISUMA PMS: hari ikintu mu kazi kawe gikeneye ko ukireba. Fungura porogaramu ukirebe.'
    },
    button: { type: 'URL', text: { en: 'Open GISUMA PMS', fr: 'Ouvrir GISUMA PMS', sw: 'Fungua GISUMA PMS', rw: 'Fungura GISUMA PMS' } }
  },
  {
    name: 'pms_approval_request',
    category: 'UTILITY',
    body: {
      en: 'GISUMA PMS: a request is waiting for your decision. Open the app to review it.',
      fr: 'GISUMA PMS : une demande attend votre décision. Ouvrez l’application pour l’examiner.',
      sw: 'GISUMA PMS: ombi linasubiri uamuzi wako. Fungua programu ulipitie.',
      rw: 'GISUMA PMS: hari ubusabe butegereje icyemezo cyawe. Fungura porogaramu ubusuzume.'
    },
    button: { type: 'URL', text: { en: 'Review', fr: 'Examiner', sw: 'Pitia', rw: 'Suzuma' } }
  },
  {
    name: 'pms_weekly_plan_request',
    category: 'UTILITY',
    body: {
      en: 'GISUMA PMS: a weekly plan is waiting for your decision. Open the app to review it.',
      fr: 'GISUMA PMS : un plan hebdomadaire attend votre décision. Ouvrez l’application pour l’examiner.',
      sw: 'GISUMA PMS: mpango wa wiki unasubiri uamuzi wako. Fungua programu uupitie.',
      rw: 'GISUMA PMS: hari gahunda y’icyumweru itegereje icyemezo cyawe. Fungura porogaramu uyisuzume.'
    },
    button: { type: 'URL', text: { en: 'Review', fr: 'Examiner', sw: 'Pitia', rw: 'Suzuma' } }
  },
  {
    name: 'pms_daily_progress',
    category: 'UTILITY',
    // {{1}} plans with a day recorded today, {{2}} plans active this month.
    variables: ['3', '5'],
    body: {
      en: 'GISUMA PMS daily progress: {{1}} of {{2}} active monthly plans recorded their work today. Open the app to see the details.',
      fr: 'GISUMA PMS, avancement du jour : {{1}} des {{2}} plans mensuels actifs ont enregistré leur travail aujourd’hui. Ouvrez l’application pour voir le détail.',
      sw: 'GISUMA PMS, maendeleo ya leo: mipango {{1}} kati ya {{2}} ya mwezi inayoendelea imerekodi kazi yake leo. Fungua programu uone maelezo.',
      rw: 'GISUMA PMS, aho imirimo igeze uyu munsi: gahunda {{1}} muri {{2}} z’ukwezi zirimo gukorwa zanditse imirimo yazo uyu munsi. Fungura porogaramu urebe ibisobanuro.'
    },
    button: { type: 'URL', text: { en: 'Open GISUMA PMS', fr: 'Ouvrir GISUMA PMS', sw: 'Fungua GISUMA PMS', rw: 'Fungura GISUMA PMS' } }
  },
  {
    name: 'pms_urgent_problem',
    category: 'UTILITY',
    body: {
      en: 'GISUMA PMS: an urgent problem has been reported. Open the app to see it.',
      fr: 'GISUMA PMS : un problème urgent a été signalé. Ouvrez l’application pour le voir.',
      sw: 'GISUMA PMS: tatizo la dharura limeripotiwa. Fungua programu ulione.',
      rw: 'GISUMA PMS: hari ikibazo cyihutirwa cyatanzwe. Fungura porogaramu ukirebe.'
    },
    button: { type: 'URL', text: { en: 'Open GISUMA PMS', fr: 'Ouvrir GISUMA PMS', sw: 'Fungua GISUMA PMS', rw: 'Fungura GISUMA PMS' } }
  }
];

export function approvedLanguages() {
  const listed = String(process.env.WHATSAPP_TEMPLATE_LANGUAGES || 'en').split(',').map((code) => code.trim()).filter(Boolean);
  return listed.length ? listed : ['en'];
}

// The Meta language code to send a template in, for a reader of `language`.
export function templateLanguage(language) {
  const wanted = META_LANGUAGE[language] || 'en';
  return approvedLanguages().includes(wanted) ? wanted : 'en';
}
