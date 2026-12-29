# Roadmap

This is a wish list, not a promise. Pick something, open an issue first so we can agree on the shape, then send a pull request. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Done (version 0.0.1)

- Secrets vault with AES-256-GCM, `{{secrets.NAME}}` and masking in outputs.
- Webhook auth: HMAC-SHA256 (with optional timestamp), bearer token, custom header.
- Steps: http (timeouts, retries, continue on error), log, delay, filter (if/else), loop, code (worker + vm), workflow.
- Dot/bracket template paths.
- SQLite storage (WAL), job queue, crash recovery, dead-letter jobs, stale-job retry.
- Idempotency keys for runs and hooks.
- Failure alerts: webhook, Slack, Discord, Telegram with a cooldown.
- Dry-run, step test, replay from a failed step.
- JSON/YAML import and export with `schemaVersion`, saved versions and restore.
- Accounts, roles (admin, editor, viewer), per-user workflows and secrets, API keys, CSRF origin check.
- SSRF guard for HTTP steps and alerts.
- Safer defaults: bind to `127.0.0.1`, CSP and security headers, same-origin API guard, API and webhook rate limits, owner-only data files.
- Windows desktop app (Electron) packaged as a zip with `automation-project.exe`, CLI (`automate`), GitHub Actions CI (lint, tests, audit), ESLint, tests, examples.

## Next (medium)

- **UI for the new features**: users page, versions list with diff, queue/dead-letter page, replay button from a chosen step, dry-run form in the editor, step reordering and duplication, better nested-step editor (forms instead of JSON text).
- **Email alerts** with SMTP settings (nodemailer) or a simple `email` channel type.
- **More triggers**: GitHub/GitLab webhook presets (signature header + event filter), incoming email (IMAP), file watcher, "on failure of workflow X".
- **Wait for a child workflow** in the `workflow` step, with a timeout.
- **Step inputs**: structured JSON bodies and header tables in the editor instead of text fields.
- **Audit log** of who changed what (login, workflow save, secret change, job retry).
- **Run retention policies** per workflow and a vacuum/backup helper script.

## Later (larger)

- **Postgres option** behind the same interface as `src/db.js`, for big deployments.
- **Separate worker process / external queue** (Redis + BullMQ) so workers can scale apart from the API.
- **Connectors/plugins**: a folder with step handlers loaded by name, with a small permission list.
- **Team sharing**: teams or organizations between per-user and single-admin.
- **Two-factor login and session management** page.
- **Multiple instances** and leader election for schedules.
- **Desktop builds for macOS and Linux**, a signed Windows `.exe`, and an installer.
- **More tests**: Playwright browser tests for the page, fuzzing for validation and templates.

## Good first issues

- Add an example workflow to `examples/`.
- Improve error messages or fix a typo in the README.
- Add a test for an edge case you found.
- Add a small helper script (backup, reset password, list runs as a table).
