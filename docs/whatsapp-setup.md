# Setting up WhatsApp for GISUMA PMS

The code is written and tested against a fake Meta service. To make it send real
messages you need to do the Meta side yourself (only the business owner can), then
put four values in Vercel. Nothing is sent until those values are set.

Two things in the app use WhatsApp:

- **"Send on WhatsApp"** (already working, needs none of this): beside a manager's latest day,
  it opens their own WhatsApp with the day written out, addressed to +250 788 676 047. They press
  send. Nothing is sent by the system.
- **Messages sent by the system** (this guide): the **evening summary** at 18:00 Kigali time
  ("3 of 5 active monthly plans recorded their work today") to the Director and the General
  Manager, and **urgent notices** (approval and budget requests, weekly-plan requests and answers,
  urgent farm problems).

What people will get from the system: those messages **only** after they confirm their number
with a code **and** switch WhatsApp on in their notification settings. Messages say what kind
of thing is waiting and nothing else: no amounts, names or projects.

## 1. Meta business account and app

1. Go to <https://business.facebook.com> and create (or open) the business account for the
   organisation. Verifying the business (Business settings → Security centre → Start
   verification) raises the daily message limit and is required to show a display name.
2. Go to <https://developers.facebook.com/apps> → **Create app** → type **Business** →
   connect it to that business account.
3. In the app, add the product **WhatsApp**. Meta creates a WhatsApp Business Account (WABA)
   and a free test number.

## 2. The sending number

1. WhatsApp → **API Setup** → **Add phone number**. Use a number the organisation owns that is
   **not** already registered on the WhatsApp or WhatsApp Business app (or delete it from the
   app first). Verify it by SMS or call.
2. Set the display name (e.g. "GISUMA PMS"); Meta reviews it.
3. Copy the **Phone number ID** shown under the number (a long number, not the phone
   number itself). This is `WHATSAPP_PHONE_NUMBER_ID`.
4. Add a payment method: WhatsApp Manager → **Payment settings**. Messages are charged per
   message by category (authentication is the cheapest).

## 3. A permanent access token

The token on the API Setup page expires after 24 hours. Do not use it in production.

1. Business settings → **Users → System users** → **Add** → name "PMS sender", role **Admin**.
2. **Assign assets**: the app (full control) and the WhatsApp account (full control).
3. **Generate new token** → app = yours → expiry **Never** → permissions
   `whatsapp_business_messaging` and `whatsapp_business_management`.
4. Copy it once; Meta does not show it again. This is `WHATSAPP_ACCESS_TOKEN`.

## 4. The message templates

WhatsApp Manager → **Message templates** → **Create template**, once per template below,
in each language you want (English first). Names must match exactly. The wording is also in
`server/lib/whatsappTemplates.js`.

| Name | Category | Text (English) | Button |
| --- | --- | --- | --- |
| `pms_verification_code` | Authentication | Written by Meta: "{{1}} is your verification code." Tick "Add security recommendation", set "Code expires in" 15 minutes | Copy code |
| `pms_action_required` | Utility | GISUMA PMS: something in your work needs your attention. Open the app to see it. | Visit website: "Open GISUMA PMS" → `https://www.projectsmanagement.site` |
| `pms_approval_request` | Utility | GISUMA PMS: a request is waiting for your decision. Open the app to review it. | Visit website: "Review" → same address |
| `pms_weekly_plan_request` | Utility | GISUMA PMS: a weekly plan is waiting for your decision. Open the app to review it. | Visit website: "Review" → same address |
| `pms_daily_progress` | Utility | GISUMA PMS daily progress: {{1}} of {{2}} active monthly plans recorded their work today. Open the app to see the details. (Sample values for Meta: 3 and 5.) | Visit website: "Open GISUMA PMS" → same address |
| `pms_urgent_problem` | Utility | GISUMA PMS: an urgent problem has been reported. Open the app to see it. | Visit website: "Open GISUMA PMS" → same address |

French, Swahili and Kinyarwanda texts are in `server/lib/whatsappTemplates.js`. Use the URL
button type "Static". Wait until each one shows **Active / Approved**. If Meta moves a utility
template to Marketing, edit the wording to keep it about the person's own pending work and
resubmit.

Until a template is approved, a message using it is refused by Meta (code 132001), recorded as
failed, and shown in the Director's message list. It is not retried.

## 5. The webhook (delivery reports)

1. In the app: **App settings → Basic** → copy the **App secret**. This is `WHATSAPP_APP_SECRET`.
2. Make up a long random string (at least 16 characters, e.g. from a password manager). This
   is `WHATSAPP_VERIFY_TOKEN`.
3. Put both in Vercel (step 6) and deploy **before** the next step, because Meta checks the
   address immediately.
4. WhatsApp → **Configuration** → Webhook → **Edit**:
   - Callback URL: `https://www.projectsmanagement.site/api/webhooks/whatsapp`
   - Verify token: the string from step 2
   - Then **Manage** webhook fields and subscribe to **messages**.

Every report Meta sends is checked against the app secret's signature; anything else is refused.

## 6. The values in Vercel

Vercel → project **project-operations-management** → Settings → **Environment Variables**,
environment **Production** only, each marked **Sensitive**:

| Name | Value |
| --- | --- |
| `WHATSAPP_ACCESS_TOKEN` | the System User token (step 3) |
| `WHATSAPP_PHONE_NUMBER_ID` | the phone number ID (step 2) |
| `WHATSAPP_APP_SECRET` | the app secret (step 5) |
| `WHATSAPP_VERIFY_TOKEN` | your random string (step 5) |
| `WHATSAPP_TEMPLATE_LANGUAGES` | the languages Meta approved, e.g. `en` or `en,fr,sw` (Kinyarwanda is `rw_RW`) |

The WhatsApp Business Account ID is not needed by the app. Then redeploy (Deployments → the
latest → Redeploy) so the values are read.

Never put these in a file in the repository, in a chat, or in the Preview environment.

## 7. Checking it works

1. Sign in, open notification settings (the bell), type your WhatsApp number under WhatsApp,
   press **Send me a code**. The code arrives from the business number; type it in.
2. Switch on "Yes, send me urgent messages on WhatsApp".
3. As the Director, open "Show the messages sent": the code shows **Delivered** or **Delivered
   and read** once Meta reports it.
4. Something urgent (an approval request) then arrives as the approval template.
5. At about 18:00 Kigali time the evening summary arrives. Vercel's free plan runs the evening
   job some time between 18:00 and 18:59. To stop the summary without touching anything else, add
   `DAILY_SUMMARY` = `off` in Vercel; to move it, change the cron in `vercel.json` (it is in UTC:
   16:00 UTC is 18:00 in Kigali).

If a message shows **Failed** or **Refused**, the code beside it (e.g. `wa_132001`: template not
approved; `wa_190`: token invalid or expired; `wa_131026`: the number cannot receive WhatsApp)
says why.
