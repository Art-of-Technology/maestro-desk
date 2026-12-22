# AI setup

Respovia uses the server's `ANTHROPIC_API_KEY` for drafts, summaries,
translation, workspace chat, triage, sentiment and KB suggestions. Browser AI requests use the existing session and workspace
headers. The browser does not receive the provider key.

## Built-in features (no AI provider, no credit)

- **Language detection** runs on the API server (`detectLanguageLocal` in
  `api/src/lib/language-detection.ts`). It needs no provider key and no
  workspace credit, so it keeps working when AI credit runs out. The browser
  still calls `/api/v1/ai/messages` with `action: 'detect_language'`; the
  server answers it directly and records only the outcome in `ai_usage_log`
  (model `built-in`, cost 0) for the Insights reliability report.
- Text too short to judge (a name, a greeting, a reference) and languages
  outside the supported list return `Unknown`; the agent then chooses the
  language. Malay is reported as Indonesian.
- **Portal help-article suggestions** (`api/src/lib/kb-suggest.ts`) are a
  keyword match over published articles that are not market-specific. See
  "Similar replies" below for the agent-side history search.
- **Triage rules** (`api/src/lib/triage-rules-engine.ts`, Configuration →
  Triage Rules) set a category, raise the priority and add tags on new tickets
  from admin-written keywords. They run before the ticket is saved, on inbound
  email, the portal form, agent-created tickets (subject only) and inbox
  messages converted to tickets. Spam and held mail are skipped. Nothing
  applies until an admin switches a rule on; the starter rules arrive switched
  off. The automatic AI triage call is separate and unchanged.
- **Template suggestions**: a response template can carry a language. On a
  ticket, the picker marks up to three templates that share topic words with
  the customer's message as Suggested, then lists the customer's language
  first. This is done in the browser (`web/js/tickets/template-search.js`).

## Translation (built-in service, AI only by explicit request)

Translation uses our own service and needs no Anthropic key or AI credit. It never falls back to the AI provider automatically.

- **Service:** `translate/` in this repo. It runs the University of Helsinki
  Opus-MT "tc-big" models (licence CC-BY 4.0, credit: Helsinki-NLP / OPUS-MT,
  Tiedemann et al.) with CTranslate2. The baseline models are baked into the image
  at pinned revisions. Optional language packages download from the pinned GitHub
  release catalogue when an admin installs them. The service logs no message text.
  It has no public address: only the API reaches it, at `TRANSLATE_URL`.
- **Languages loaded today:** English, Spanish, Finnish. Pairs without English
  go through English. `GET /api/v1/ai/status` lists them as
  `builtin_translation`.
- **Request:** the browser still posts `action: 'translate'` to
  `/api/v1/ai/messages`, now with `targetLanguage` (and optionally
  `sourceLanguage`, `translateFormat: 'array'`). When the service has both
  languages, the API answers from it before any credit is reserved and logs
  `ai_usage_log` with model `built-in-translate`, cost 0. The email subject,
  header, signature and footer of a reply take the same route.
- **Failure:** unsupported languages, an unavailable service or incomplete output return a translation error and keep the draft. `engine: 'ai'` is the explicit paid opt-in used by "Improve with AI". Translate-back and email subject/header/signature/footer translation never opt in. Built-in requests without a target language are rejected. Explicit paid requests can still describe the target in their prompt.
- **Safety checks:** the service translates sentence by sentence and retries a
  line as a whole if a number or a name went missing or the length is far off.
  Web and email addresses and the brand name must also come back as written.
  A text that still fails is returned with `flagged: true`: the app warns the
  agent. First-message previews include the translated subject and its
  translation back. The send uses that exact subject and refuses a stale
  subject or a conversation that has already started. Flagged header,
  signature, footer or legacy unpreviewed subject translations stop the
  send and preserve the draft. The
  service runs a few requests at a time and answers "busy" beyond that; the
  API reports a translation failure without contacting AI.
- **Terminology:** `translate/terms.json` rewrites wording the models misread
  without context (Spanish "retiro" is read as "retreat" unless it says
  "retiro de dinero"). Add entries there, with a test in
  `translate/test_server.py`, when agents report a recurring wrong term.
- **Settings:** `TRANSLATE_URL` (empty = service not used; staging and local
  development leave it empty) and `TRANSLATE_API_KEY`, which must match the
  service's own `TRANSLATE_API_KEY`. Production refuses to start with a URL
  and no key, and the service refuses to start without a key unless
  `TRANSLATE_ALLOW_NO_KEY=1` is set (developer machines only).
- **Memory:** a model is about 250 MB. The service loads a model when a
  request needs it, keeps the two most recently used (`TRANSLATE_MAX_MODELS`)
  and lets go of any not used for 15 minutes (`TRANSLATE_IDLE_SECONDS`, 0 =
  never). Measured: about 25 MB idle and about 520 MB in use, including with
  all four language directions arriving at once. A 1 GB limit is enough. At
  start-up every model is loaded once as a self-check before the service
  reports healthy, so a broken image fails its deploy.
  The first translation after a change of language waits about a second for
  the load; the translations themselves are identical.
- **Adding a language:** Platform Admins use Settings → Translation languages.
  Choose Install language or Retry installation from the compatible catalogue.
  Packages contain both English directions; other pairs use English as a pivot.
  The service downloads a pinned archive, checks its size, checksum, contents and
  both models, then activates it atomically. No customer text goes to the package host.
  Downloads run in the background, one at a time; existing languages keep working.
  Other API processes discover installed pairs within 30 seconds.
- **Persistent storage:** mount the named volume `respovia-translation-packages`
  at `/data` on the translation application (one replica). `/data/packages` must
  be writable by UID 10001. Keep this volume on redeploy; do not mount over `/models`.
  On restart, every model file is checked against the trusted catalogue before loading;
  damaged packages and interrupted installs become retryable. Storage failures do not
  prevent the baked-in languages from starting.
  Runtime installers never run model conversion or arbitrary commands.
- **Maintaining the catalogue:** pinned model sources and licences live in
  `translate/package-sources.json`. Build the Dockerfile's `tooling` target and run
  `build_packages.py` with an empty, writable `/output`. Existing archives are rejected
  so old or interrupted builds cannot be silently reused. Test the resulting packages, publish
  the archives as assets on the `translation-packages-v1` GitHub release, and commit
  the generated `catalogue.json`. Never replace published assets: new versions need
  a new release and checksum. Only vetted compatible packages belong in this catalogue.
  Packages carry source attribution, model cards and licences. Installation does
  not certify translation quality; agents should still check important wording.
- **Running it locally:** `docker build -t respovia-translate translate`, then
  `docker run -e TRANSLATE_ALLOW_NO_KEY=1 -p 127.0.0.1:5000:5000 respovia-translate` and set
  `TRANSLATE_URL=http://127.0.0.1:5000`. The first build downloads about
  1 GB of models.

## Production setup

1. In Dokploy's **respovia-api** application, verify `ANTHROPIC_API_KEY` is
   present and that the Anthropic account has billing credit. Keep its existing
   value if it works. Do not put it in the frontend environment or a browser.
2. Release the API first, then **respovia-web**, from the same reviewed commit.
   No database migration or additional environment variable is required.
3. Review the intended brand's balance in **Platform → Brands**. To change it,
   use the existing platform-admin API: `PATCH /api/v1/god/brands/:id` with
   `ai_credits_micro` set to the agreed balance. The current brand screen shows
   the balance but has no edit control. Do not change another brand's balance.
   The field is in micro-USD: 1,000,000 means $1. This sets an absolute internal
   allowance, not an increment or a payment to Anthropic. Choose the allowance
   with the workspace owner and avoid replacing it while AI calls are in flight.
4. In that workspace's **Settings → AI Assistant**, select a model and click
   **Check connection**. This checks the server key and model access without a
   paid generation. It does not prove the provider account has billing credit.
5. Confirm the displayed workspace credit, then try a short synthetic draft,
   summary, translation and chat. Check that `ai_usage_log` records each action
   and that the workspace credit decreases by the recorded cost.
6. Keep **Include player account details** off unless the workspace has opted
   in. Only workspace admins can change this existing setting.

The reviewed implementation supports the existing Sonnet 4.6, Haiku 4.5 and
Opus 4.7 options. The agent's model preference applies to interactive requests;
triage, sentiment and KB ranking retain their existing server model choices.

## Privacy and context

Chat reads records on the server, scoped to the authenticated workspace. The
context selectors include at most 100 records per source, capped at 50,000
characters in total. Results describe a sample, not workspace-wide totals.
Customer context includes names and identifiers; VIP tier, brand and
jurisdiction require `ai_player_enrichment`. AML fields, contact details and
live account balances are not added to chat context. Existing triage enrichment
retains its own opt-in handling. Free-form ticket text and messages entered by
agents can still contain personal information.

Chat history is stored in the current tab's session storage, separated by user
and workspace. Legacy unscoped browser history is not loaded or migrated because
its owner cannot be established. Legacy browser provider keys are removed when
the updated client loads.

## Request controls and accounting

- Only authenticated workspace members (or platform administrators) can call
  `/api/v1/ai/status`, `/check` and `/messages`.
- POSTs are limited to 60 per user/workspace per minute. Limiter failures block
  calls. Request bodies are capped at 256 KiB, conversation text at 60,000
  characters, messages at 40 and output at 2,048 tokens.
- The relay accepts only priced models. It reserves a conservative allowance
  before calling the provider, then refunds the unused portion and writes the
  usage record in one database transaction. Simultaneous relay calls cannot
  reserve the same credit. An allowance too small for the reservation returns
  HTTP 402 even if the eventual actual cost might have fit.
- Provider calls have a 45-second timeout and automatic retries disabled.
  Provider failures refund the reservation and return a generic error. An
  ambiguous network timeout may still have incurred provider usage.
- A process crash between reservation and settlement, or a settlement DB
  failure, can leave the reservation charged. Operators must reconcile unusual
  differences with provider usage before adjusting the internal allowance.
  The existing triage/sentiment/KB preflight accounting is unchanged; this relay
  does not turn the entire application's allowance into a strict billing cap.

The API uses the existing [Anthropic Messages API](https://platform.claude.com/docs/en/api/messages/create).
The browser's content security policy no longer permits direct Anthropic calls.

## Validation and rollout status (2026-09-09)

- The local server key passed model access checks for Sonnet 4.6 and Opus 4.7.
- Five real generation requests passed under Node + tsx, using synthetic text
  and an isolated local Postgres 17 database. Haiku handled draft, summary,
  translation and detection; Sonnet handled chat. Total recorded cost was
  $0.002886 and the balance matched the usage ledger exactly. Test users and
  workspaces were removed afterwards.
- 613 backend tests passed, including database-backed workspace isolation;
  typechecking passed. Frontend build, import/header audits and route/detail
  smokes passed. `scripts/ai-browser-check.mjs` exercises all interactive AI
  actions, settings events, error handling and chat isolation with fixture APIs.
- Production key validity, provider billing and per-brand balances have **not**
  been verified. Production access is not configured in this session. No
  production deployment or credit change has been made.

## Similar replies (built-in search)

- The **Similar replies** button lists past replies to similar questions from
  resolved and closed tickets of the same brand and market
  (`GET /api/v1/tickets/:id/previous-replies`). It is a keyword search in
  Postgres: no provider call and no workspace credit, so it works with zero
  credit. It needs the `tickets.view_all` permission, not `tools.ai`.
- **Use this reply** inserts the text through the template preview, so
  placeholders such as `{name}` must be filled in first.
- **Write with AI** (`similar_reply`) still drafts a new reply from those
  matches and still costs credit. The two paid search steps
  (`reply_search_expand`, `reply_search_rank`) were removed.
- Keyword search only finds history that shares words with the question. It
  does not match across languages or very different wording.
