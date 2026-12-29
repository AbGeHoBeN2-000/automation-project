# automation-project

**Version 0.0.1**

> hello world i’m building an automation platform for dev that need a little automation in their life. it’s going to be versatile so it fits a lot use cases. for now it’s just automation-project. it will be free and open source forever. i’m also searching for people who want to commit to this project.

A Windows desktop automation app for developers. Make a workflow, pick a trigger (webhook, schedule or manual), add steps, and watch each run. It keeps secrets encrypted, checks webhook signatures, retries failed HTTP calls, runs jobs through a queue, sends failure alerts, and has a CLI. Data lives in one SQLite file.

## Download

Get the Windows app from the [Version 0.0.1 release](https://github.com/AbGeHoBeN2-000/automation-project/releases/tag/v0.0.1):

1. Download [`automation-project-desktop-win64.zip`](https://github.com/AbGeHoBeN2-000/automation-project/releases/download/v0.0.1/automation-project-desktop-win64.zip).
2. Unzip the file.
3. Open `automation-project.exe`.

## What is in version 0.0.1

- **Secrets vault**: encrypted values (`AES-256-GCM`) with `{{secrets.NAME}}` in URLs, headers, bodies, code and alert URLs. Values are masked as `***` in run output.
- **Webhook security**: HMAC-SHA256 signatures (GitHub style, optional timestamp), bearer tokens, or a custom header. The secret comes from the vault.
- **More steps**: `http` (timeout, retries with backoff, continue on error), `log`, `delay`, `filter` (if/else with nested steps), `loop`, `code` (sandboxed JavaScript), `workflow` (start another workflow).
- **Templates**: `{{payload}}`, `{{prev}}`, dot and bracket paths (`{{prev.data.items[0].id}}`), `{{item}}`, `{{index}}`, `{{steps.0}}`, `{{secrets.NAME}}`.
- **Job queue in SQLite** (WAL mode): runs are queued as jobs, survive a restart, interrupted jobs are picked up again, failed jobs retry and then go to a dead-letter list (`/api/jobs`).
- **Retries and limits**: per-step timeout, retries for network errors, 408, 429 and 5xx, response size cap, payload size cap, output size cap, run history cap.
- **Idempotency**: send `Idempotency-Key` on a run or webhook call and duplicate events return the first run.
- **Failure alerts**: webhook, Slack, Discord or Telegram, with a cooldown per workflow.
- **Dry-run, step test and replay**: test a whole workflow or one step with mock data, and replay a failed run from the failed step.
- **Import, export, versions**: flows as JSON or YAML (with `schemaVersion`), a saved version on every change, and restore.
- **Accounts and roles** (optional): `AUTH_REQUIRED=1` turns on email/password login, roles `admin`, `editor`, `viewer`, per-user workflows and secrets, and API keys for scripts. Wrong logins are rate limited per email and per IP.
- **SSRF guard**: HTTP steps and alert channels cannot reach loopback, private, link-local or cloud metadata addresses unless you allow it.
- **Safer defaults**: the desktop backend listens only on `127.0.0.1` on a free port, sends CSP and other security headers, blocks cross-origin API calls, rate limits API and webhook calls per IP, and keeps data files owner-only.
- **CLI**: `automate list | run | runs | import | export | replay | versions | restore | secrets | whoami`.
- **Windows desktop app**: an Electron window with the full UI, packaged as a zip with `automation-project.exe`; GitHub Actions CI, ESLint, examples, contributor docs.

## What you need

- For the app: Windows 10 or 11 (64-bit). Nothing else to install.
- For source work: Node.js **22.13 or newer** (Node 24 LTS is best) and Git. It uses the built-in `node:sqlite` module, so there is no native database package to compile.

## Quick start

### Run the desktop app (Windows)

1. Download [`automation-project-desktop-win64.zip`](https://github.com/AbGeHoBeN2-000/automation-project/releases/download/v0.0.1/automation-project-desktop-win64.zip) from the [release page](https://github.com/AbGeHoBeN2-000/automation-project/releases/tag/v0.0.1) and unzip it.
2. Open the folder and double-click `automation-project.exe`.
3. The app window opens. Data is saved in `%APPDATA%\automation-project`.

The app is not code-signed yet, so Windows SmartScreen may ask you to confirm. It starts its own local backend on `127.0.0.1` on a free port; other machines cannot reach it.

### Run from source

```bash
npm install
npm run desktop
```

This opens the same desktop window. To build the Windows zip again, run `npm run build:desktop` (needs `zip` on the build machine). `npm start` starts only the local backend on http://127.0.0.1:3001 for API work, the CLI and tests.

## Try it in one minute

1. Press **New workflow**. Name it `Test`, keep trigger **Webhook**, and set step 1 to `GET https://httpbin.org/get`.
2. Press **Save workflow**, then **Run**. Open **Run history**.
3. Send a webhook with curl:

```bash
curl -X POST http://127.0.0.1:<port>/api/hooks/<workflow-id> \
  -H "Content-Type: application/json" \
  -d '{"hello":"world"}'
```

Use the webhook link shown on the workflow card for `<workflow-id>` (the desktop app picks a free port). Import one of the files in [`examples/`](examples/) from the **Import** button to see schedules, filters, loops, code steps and webhook signatures.

## Triggers

| Trigger | How it starts |
| --- | --- |
| `webhook` | `POST /api/hooks/<workflow-id>`. The body (or query string when the body is empty) is the payload. The page shows the link. |
| `schedule` | A cron expression, e.g. `*/5 * * * *` (5 fields) or `*/10 * * * * *` (with seconds). |
| `manual` | Only from the **Run** button, the CLI, or `POST /api/workflows/:id/run`. |

## Steps

Steps run in order and stop at the first failure, unless the step has `continueOnError: true`. A workflow has at most 20 top-level steps, branches and loops have at most 10 each, nesting goes up to 3 levels and 100 steps in total.

| Type | Fields | What it does |
| --- | --- | --- |
| `http` | `method`, `url`, `headers`, `body`, `timeoutMs` (50–60000, default 15000), `retries` (0–5), `retryDelayMs`, `continueOnError` | Sends the request. Retries network errors, 408, 429 and 5xx with growing delay (uses `Retry-After` when present). |
| `log` | `message` | Writes text into the run record. |
| `delay` | `ms` (0–300000) | Waits. |
| `filter` | `condition: { left, op, right }`, `then: [steps]`, `else: [steps]` | Runs one branch. Ops: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `notContains`, `exists`, `notExists`, `matches` (regular expression). |
| `loop` | `items` (a template that gives a list), `maxIterations` (1–500, default 100), `body: [steps]` | Runs the body for each item with `{{item}}` and `{{index}}`. |
| `code` | `code`, `timeoutMs` (50–5000, default 1000) | Runs JavaScript in a worker thread with a memory cap. Variables: `payload`, `prev`, `prevValue`, `item`, `index`, `steps`, `secrets`. Use `return` to send a JSON value. No `require`, no `process`, no network helpers. |
| `workflow` | `workflowId`, `payload` (optional) | Queues another (enabled) workflow. Chains stop at depth 5. A workflow cannot call itself. |

After a `filter` or `loop`, `{{prev}}` is the output of the last step that ran inside it. Failures inside a branch or loop fail the run and mark the block failed.

### Templates

| Template | Value |
| --- | --- |
| `{{payload}}` | Trigger data (JSON when it is an object). |
| `{{payload.customer.name}}` | A field in the payload. Bracket form works too: `payload.items[0].id`. |
| `{{prev}}` | The previous step output as text (for `http`: `200 OK {...}`). |
| `{{prev.data.id}}` | A field in the previous HTTP JSON body, or in the value a `code` step returned. |
| `{{item}}`, `{{index}}` | Current item and position inside a `loop`. |
| `{{steps.0}}` | Structured value of top-level step 0. |
| `{{secrets.NAME}}` | A secret value from the vault. |

If a text is exactly one placeholder, the step gets the raw value (object, number, list). An unknown template name or a missing secret fails the step with a clear message.

## Secrets

Open **Secrets** in the page (or `automate secrets set API_KEY ...`) and save values. Names use capital letters, digits and `_`. The server encrypts values with AES-256-GCM before saving them. The key comes from `MASTER_KEY` (64 hex characters, e.g. `openssl rand -hex 32`) or from `data/master.key`, which is generated on first start with owner-only permissions.

- Keep `MASTER_KEY` or `data/master.key` safe. Without it, saved secrets cannot be read; set them again.
- Values never come back through the API. Run output, errors and alert texts show `***` instead of a secret value.
- Each user has their own secrets, and a workflow always runs with the secrets of its owner.
- Exported workflows keep secret **names** only, never values.

## Webhook security

Edit a webhook workflow and open **Webhook security**:

| Mode | What the caller must send |
| --- | --- |
| `none` | Nothing (anyone with the link). |
| `bearer` | `Authorization: Bearer <secret value>` |
| `header` | Your header (e.g. `X-Api-Key`) with the secret value. |
| `hmac` | `X-Hub-Signature-256: sha256=<hex>` where the hex is HMAC-SHA256 of the **raw body** with the secret. With a timestamp header set: the header holds Unix seconds, the signature covers `<timestamp>.<raw body>`, and old timestamps are rejected (`toleranceSec`, default 300). |

The secret is read from the vault by name (`secretName`). If it is missing the hook answers 409. A bad or missing signature answers 401 and makes no run.

Sign a test call:

```bash
BODY='{"hello":"world"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$HOOK_SECRET" | sed 's/^.* //')
curl -X POST http://127.0.0.1:<port>/api/hooks/<id> -H 'Content-Type: application/json' \
  -H "X-Hub-Signature-256: sha256=$SIG" -d "$BODY"
```

## Failure alerts

In the workflow editor, tick **Send an alert when a run fails** and add channels as a JSON list (up to 5):

```json
[
  { "type": "slack", "url": "https://hooks.slack.com/services/{{secrets.SLACK_WEBHOOK}}" },
  { "type": "discord", "url": "https://discord.com/api/webhooks/{{secrets.DISCORD_ID}}/{{secrets.DISCORD_TOKEN}}" },
  { "type": "telegram", "url": "https://api.telegram.org/bot{{secrets.TG_TOKEN}}/sendMessage", "chatId": "-100123" },
  { "type": "webhook", "url": "https://example.com/alerts" }
]
```

`webhook` posts JSON with `event: "run.failed"`, `text`, `workflow` and `run`. Slack gets `{text}`, Discord `{content}`, Telegram `{chat_id, text}`. One message per channel per `cooldownSec` (default 300) per workflow. **Send test alert** ignores the cooldown.

Email is not built in. Use a `webhook` channel to an email relay if you need mail.

## Reliability

- **Queue**: a run is a row in `runs` plus a job in `jobs`. Workers claim jobs with an SQLite transaction (default 2 workers). `POST /api/workflows/:id/run` and webhooks wait for the run to finish (`RUN_WAIT_MS`, default 30 s) and then answer as before; add `?wait=0` to queue and return 202 at once.
- **Crash recovery**: on start, jobs left `running` longer than 5 minutes go back to `queued` and run again. Step records are rebuilt for the run that was interrupted.
- **Retries**: HTTP step retries are inside the step. A job that throws an internal error retries with backoff (1 s, 2 s) and then becomes `dead`; admins can see and retry dead jobs with `GET /api/jobs?status=dead` and `POST /api/jobs/:id/retry`.
- **Idempotency**: send `Idempotency-Key: <value>` on `POST /run` or `POST /api/hooks/:id`; the same key returns the same run with `duplicate: true`.
- **Caps**: payload (256 KiB), HTTP response body (256 KiB, extra is cut with a note), stored step output (20000 characters), 500 step records per run, last 200 runs per workflow (`MAX_RUNS_PER_WORKFLOW`; older runs are pruned with their step records).

## Accounts and roles

By default (`AUTH_REQUIRED=0`) the desktop app has one local admin and no login. Use that on your own machine. Set `AUTH_REQUIRED=1` before you start the app (or `npm run desktop`) to turn accounts on:

With `AUTH_REQUIRED=1`:

- The first visit (or `POST /api/auth/setup`) creates the admin account. Setup works only once.
- Roles: `admin` sees every workflow, manages users and the job queue; `editor` manages their own workflows and secrets; `viewer` can only read and run nothing that changes data.
- Workflows and secrets belong to one user. Other users get 404.
- Login uses an HttpOnly, SameSite=Lax cookie; cookie requests that change data from another origin are blocked.
- Wrong passwords are limited two ways inside `LOGIN_WINDOW_SECONDS` (default 900): per IP and email after `LOGIN_MAX_ATTEMPTS` fails (default 5), and per IP across all emails after `LOGIN_MAX_IP_ATTEMPTS` fails (default 20). The reply is 429 with a `Retry-After` header, even for the right password. A correct login clears the email count, not the IP count. The IP is the TCP address, not `X-Forwarded-For`, so a client cannot spoof it. Counters live in memory and reset on restart.
- API calls and webhook calls are also limited per IP inside `RATE_LIMIT_WINDOW_SECONDS` (default 60): `API_RATE_LIMIT` (default 600) for `/api/*` and `HOOK_RATE_LIMIT` (default 120) for `/api/hooks/*`. The reply is 429 with `Retry-After`. `/api/health` is not limited.
- `POST /api/auth/keys` (or the CLI) makes an API key like `ap_...`. Only its hash is stored; the full key is shown once. Send it as `Authorization: Bearer ap_...`.
- The admin adds users with `POST /api/users` (or the CLI/curl) — there is no user page in the UI yet.

## Import, export, versions, CLI

- **Export**: the `Export JSON` / `YAML` buttons on a card, or `GET /api/workflows/:id/export?format=json|yaml`. The file has `schemaVersion: 1` and no secret values.
- **Import**: the **Import** button, `POST /api/workflows/import` (JSON body or YAML text with `Content-Type: text/yaml`), or the CLI. The file is checked with the same rules as the editor.
- **Versions**: each save keeps a copy (last 50). `GET /api/workflows/:id/versions`, `GET .../versions/:version`, `POST .../versions/:version/restore`.
- **Runs export**: `GET /api/runs/export?format=ndjson|json&workflowId=...`.

CLI (`npx automate ...` after `npm install`, or `node src/cli.js ...` while developing):

```bash
export AUTOMATE_URL=http://localhost:3001     # default
export AUTOMATE_TOKEN=ap_...                  # only when AUTH_REQUIRED=1
automate whoami
automate list
automate run <workflowId> --payload '{"hello":"world"}'
automate runs <workflowId>
automate export <workflowId> --format yaml -o flow.yaml
automate import flow.yaml
automate replay <runId> [--from <stepIndex>]
automate versions <workflowId>
automate restore <workflowId> <version>
automate secrets list
automate secrets set API_KEY my-value
```

## Configuration

| Variable | Default | Use |
| --- | --- | --- |
| `PORT` | free port (desktop) / `3001` (server) | HTTP port of the local backend. |
| `HOST` | `127.0.0.1` | Listen address. The desktop app always uses `127.0.0.1`. |
| `DATA_DIR` | `%APPDATA%\automation-project` (desktop) / `./data` (server) | Folder for `app.db`, `master.key` and the WAL files. |
| `MASTER_KEY` | (key file) | 32-byte key for secrets: 64 hex characters or base64. |
| `AUTH_REQUIRED` | `0` | `1` turns on accounts, roles and API keys. |
| `ALLOW_PRIVATE_NETWORKS` | `0` | `1` lets HTTP steps and alerts call loopback/private addresses. |
| `PUBLIC_BASE_URL` | (from request) | Fixed base for webhook links behind a proxy, e.g. `https://automation.example.com`. |
| `WORKER_CONCURRENCY` | `2` | Queue workers. |
| `WORKER_POLL_MS` | `200` | How often the queue looks for due jobs. |
| `RUN_WAIT_MS` | `30000` | How long `POST /run` and hooks wait for the result. |
| `MAX_RUNS_PER_WORKFLOW` | `200` | Stored runs per workflow. |
| `MAX_RESPONSE_BYTES` | `262144` | Largest HTTP response body read. |
| `MAX_PAYLOAD_BYTES` | `262144` | Largest trigger payload. |
| `HTTP_TIMEOUT_MS` | `15000` | Default step timeout. |
| `SESSION_DAYS` | `7` | Login cookie life. |
| `LOGIN_MAX_ATTEMPTS` | `5` | Wrong passwords per IP and email before login is blocked. |
| `LOGIN_MAX_IP_ATTEMPTS` | `20` | Wrong passwords per IP across all emails before login is blocked. |
| `LOGIN_WINDOW_SECONDS` | `900` | Time window for the wrong-password counts. |
| `API_RATE_LIMIT` | `600` | API requests per IP in the rate window. |
| `HOOK_RATE_LIMIT` | `120` | Webhook requests per IP in the rate window. |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Time window for the API and webhook rate limits. |

## Data, backup and the old db.json

- Everything is in `app.db` (SQLite, WAL mode), in `%APPDATA%\automation-project` for the desktop app or `data/` for `npm start`. Stop the app or use `sqlite3 app.db ".backup backup.db"` to copy it. Do not lose `master.key` (or `MASTER_KEY`). The data folder is owner-only (0700), and `app.db` and `master.key` are owner-only (0600).
- Upgrading from version 0.1: if `data/db.json` exists and the database has no workflows yet, the server imports workflows and runs once and renames the file to `db.json.migrated`. A broken `db.json` is skipped with a warning; the server starts clean.
- `data/`, `node_modules/`, `.env`, screenshots and zip files are ignored by Git.

## API

All paths are under `/api`. JSON in, JSON out. With `AUTH_REQUIRED=1` send the session cookie (browser) or `Authorization: Bearer ap_...`.

| Method | Path | Use |
| --- | --- | --- |
| GET | `/health` | Status and auth mode. |
| GET | `/auth/status`, `/auth/me` | Auth mode, setup state, current user. |
| POST | `/auth/setup`, `/auth/login`, `/auth/logout` | Account session. |
| GET/POST | `/auth/keys`, DELETE `/auth/keys/:id` | API keys. |
| GET/POST/PUT/DELETE | `/users`, `/users/:id` | Admin: manage accounts. |
| GET | `/secrets` | List secret names (never values). |
| PUT/DELETE | `/secrets/:name` | Save or remove a secret. |
| GET/POST | `/workflows` | List (with `hookUrl`, `lastRun`) or create. |
| GET/PUT/DELETE | `/workflows/:id` | Read, update, delete. |
| POST | `/workflows/:id/run` | Run now (waits; `?wait=0` to queue). |
| POST | `/workflows/:id/dry-run` | Run with no history row. |
| POST | `/workflows/:id/test-step` | Run one step with `{ index, payload, prev }`. |
| POST | `/workflows/:id/test-notify` | Send a test alert to all channels. |
| GET | `/workflows/:id/export?format=` | JSON or YAML. |
| POST | `/workflows/import` | Create from JSON or YAML. |
| GET | `/workflows/:id/versions`, `.../versions/:v` | Version list and content. |
| POST | `/workflows/:id/versions/:v/restore` | Restore as a new version. |
| POST | `/hooks/:id` | Webhook trigger (signature check, `Idempotency-Key`). |
| GET | `/runs?workflowId=&status=&limit=` | History, newest first (max 50 by default). |
| GET | `/runs/export?format=ndjson\|json` | Export runs. |
| GET | `/runs/:id`, POST `/runs/:id/replay` | One run; replay from `fromStep` (default: failed step). |
| GET | `/jobs?status=`, POST `/jobs/:id/retry` | Admin: queue and dead-letter jobs. |

## Tests and lint

```bash
npm run lint
npm test
```

- `tests/full.test.mjs`: 64 API and runner checks (validation, templates, webhooks, schedules, history caps, restart, crash recovery). It starts its own server on port 4200 with a temporary data folder and a local echo server — no internet needed.
- `tests/advanced.test.mjs`: 51 checks for secrets, webhook auth, step types, retries, timeouts, idempotency, dry-run, replay, import/export, versions, alerts, queue retry, chain depth, SSRF blocking, security headers, file permissions, embedded desktop backend, accounts and roles, login rate limits, API and webhook rate limits, API keys, CLI, and the old `db.json` import. Ports 4310–4315 must be free.
- `npm test` runs both files with `node --test`. The tests use only local HTTP servers and temporary folders.

## Security notes and limits

- The desktop app starts its local backend on `127.0.0.1` on a free port, so other machines cannot reach it. The window blocks navigation to other addresses and new windows, has Node integration off, turns sandbox and context isolation on, and denies permission requests.
- If you start the server directly (`npm start`), it binds to `127.0.0.1` by default. Keep that unless other machines must connect; then set `HOST=0.0.0.0`, turn on `AUTH_REQUIRED=1`, and put TLS in front (reverse proxy or tunnel). Set `PUBLIC_BASE_URL` so webhook links are right.
- Responses send a Content-Security-Policy, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`. Requests to `/api/*` from another origin get 403; there is no CORS allow header. Webhooks stay callable from any origin because external services call them.
- `ALLOW_PRIVATE_NETWORKS=1` turns the SSRF guard off. Only do that when every editor is trusted.
- The SSRF guard checks the URL and every DNS answer before each request and redirect. A DNS name that changes its answer between the check and the connection (DNS rebinding) is a remaining risk; run untrusted workflows on a host without access to sensitive internal services.
- The `code` step runs in a worker thread with a memory cap in a `vm` context without `require` or `process`, but a `vm` context is not a hard security boundary against a determined attacker. Give editor accounts only to people you trust with code execution on the server.
- Login, API and webhook calls are rate limited per IP. Behind a reverse proxy, all clients share the proxy's address for the per-IP limit, so add a proxy rate limit too. Restarting the server clears the counters.
- The queue runs inside the server process. One server instance per database file is the supported setup (for more, move the queue to Redis/BullMQ).

## Design

The page follows the design system made with the UI UX Pro Max skill (https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) for a developer automation dashboard:

- **Style:** Dark Mode (OLED) with a night-slate palette and green, red and amber status colors.
- **Fonts:** Fira Code for headings, names and code; Fira Sans for body text. Font files are in `public/fonts`, so the app needs no internet to look right.
- **Details:** SVG icons, visible keyboard focus, reduced motion support, layouts for 375 px to 1440 px, dialogs that keep focus and give it back, and a live status message for screen readers.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests, code layout and how to add a step type. Ideas that are not done yet are in [ROADMAP.md](ROADMAP.md). Report security problems as described in [SECURITY.md](SECURITY.md).

## License

MIT (see `LICENSE` in the repository).
