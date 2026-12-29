# Contributing to automation-project

Thanks for helping! This project is meant to stay small, readable and easy to run. Bug reports, docs fixes, tests, examples and focused pull requests are all welcome.

## Set up

You need Node.js 22.13 or newer (24 LTS is best) and Git.

```bash
git clone https://github.com/AbGeHoBeN2-000/automation-project.git
cd automation-project
npm install
npm run desktop    # opens the desktop window
```

`npm run build:desktop` builds the Windows zip (`automation-project-desktop-win64.zip`). `npm start` starts only the local backend on http://127.0.0.1:3001 for API work, the CLI and tests.

For local work without accounts, keep `AUTH_REQUIRED` unset. To try accounts:

```bash
AUTH_REQUIRED=1 npm run desktop
```

## Checks before you open a pull request

```bash
npm run lint
npm test
```

- Both must pass. CI runs them on Node 22 and 24 and runs `npm audit --audit-level=high`.
- Tests must not need the internet: use a local HTTP server like the echo server in `tests/full.test.mjs`.
- Tests use temporary data folders and must leave `data/` alone.
- Never commit `data/`, `node_modules/`, `.env`, API keys or secrets.

## Code layout

| Path | What lives there |
| --- | --- |
| `electron/main.js` | Desktop window: starts the embedded backend and loads the UI in a sandboxed window. |
| `src/embedded.js` | Starts the backend in one process on `127.0.0.1` with a free port for the desktop app. |
| `scripts/build-desktop.mjs` | Builds the Windows app folder and zip with the `.exe`. |
| `server.js` | Headless entry point for the API, CLI and tests: config, database, services, HTTP server, shutdown. |
| `src/app.js` | Express routes, access checks, body parsing, error handling. |
| `src/config.js` | Environment variables with defaults and limits. |
| `src/db.js` | SQLite schema, row mappers, the one-time `db.json` import. |
| `src/validate.js` | Validation and cleanup for workflows, steps, webhook auth and alerts. |
| `src/runner.js` | Step execution: http, log, delay, filter, loop, code, workflow; retries; caps. |
| `src/runs.js` | Run lifecycle: queue a run, process it, save steps, replay, dry-run, step test. |
| `src/queue.js` | SQLite job queue with retries, dead-letter state and crash recovery. |
| `src/scheduler.js` | Cron schedules that queue runs. |
| `src/templates.js` | `{{...}}` rendering and dot/bracket paths. |
| `src/ssrf.js` | Outgoing URL checks and safe redirect handling. |
| `src/secrets.js`, `src/crypto.js` | Encrypted secret store, password hashing, masking. |
| `src/webhook-auth.js` | Bearer, header and HMAC checks for hooks. |
| `src/auth.js` | Users, sessions, API keys, roles. |
| `src/login-limit.js`, `src/rate-limit.js` | Login, API and webhook rate limits. |
| `src/alerts.js` | Failure alerts for webhook, Slack, Discord and Telegram. |
| `src/portability.js` | Export/import documents as JSON or YAML. |
| `src/cli.js` | The `automate` command. |
| `public/index.html` | The UI page shown in the desktop window (HTML, CSS and JS in one file). |
| `tests/` | Backend tests (`*.test.mjs`). |
| `examples/` | Importable example workflows. |

Keep the style of the code around you: CommonJS on the server, 2 spaces, single quotes, semicolons, small functions, clear error messages that say what to fix.

## Add a new step type

1. `src/validate.js`: add the type to `STEP_TYPES` and clean its fields in `cleanSteps`.
2. `src/runner.js`: add a branch in `exec()` that sets `record.output` and `value` (the structured value for `{{prev.x}}`). Throw an `Error` to fail the step.
3. `public/index.html`: add fields in `stepTemplate`, `stepDraft`, `readStepsFromForm`, `buildStepsPayload`, and a label in `STEP_TYPES_OPTIONS`. Add a line in `stepRowHtml` for the card.
4. `tests/advanced.test.mjs`: add tests for success, failure and validation.
5. `README.md`: add the step to the table and, if needed, an example in `examples/`.

## Database changes

The schema is created with `CREATE TABLE IF NOT EXISTS` in `src/db.js`, so an existing `app.db` keeps working when you add tables. If you change an existing table, add a small migration in `openDatabase` that checks `PRAGMA table_info` and runs `ALTER TABLE`. Never drop user data.

## Pull requests

- One topic per pull request; describe what changes and how you tested it.
- Update the docs and tests in the same pull request.
- Do not bump versions, do not commit screenshots or zip files, and do not reformat unrelated code.
- By contributing you agree your work is released under the MIT license.
