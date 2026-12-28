# automation-project

> hello world i’m building an automation platform for dev that need a little automation in their life. it’s going to be versatile so it fits a lot use cases. for now it’s just automation-project. it will be free and open source forever. i’m also searching for people who want to commit to this project.

A small automation platform for developers. Create a workflow, pick a trigger, add HTTP steps, and see each run.

## What you need

- Node.js 20 or newer (this includes `npm`). Check with `node -v`.

## Download and run it

1. Download `automation-project.zip` and unzip it. Or copy this folder.
2. Open a terminal in that folder.
3. Install the parts it needs: `npm install`
4. Start it: `npm start`
5. Open http://localhost:3001 in your browser.

To use another port, set `PORT` before you start:

- Mac or Linux: `PORT=8080 npm start`
- Windows PowerShell: `$env:PORT=8080; npm start`

Your workflows and run history are saved in `data/db.json`. Keep that file to keep your data. Delete it to start clean.

## Run the tests

`npm test` starts its own copy of the server on port 4200 and checks the API: validation, triggers, steps, templates, failures, schedule start and stop, history limits, restart, the data file, and that local fonts are served. It backs up and restores `data/db.json`. Port 4200 must be free.

## What it does

- **Triggers**
  - `webhook` — `POST /api/hooks/<workflow-id>` starts the workflow. The request body (or query string) is the payload. The page shows the full link to copy.
  - `schedule` — runs on a cron expression, e.g. `*/5 * * * *` (every 5 minutes).
  - `manual` — only runs when you press **Run**.
- **Steps** (run in order, stop at the first failure)
  - `http` — sends an HTTP request (GET/POST/PUT/PATCH/DELETE, headers as JSON, optional body).
  - `log` — writes a message into the run record.
- **Templates** — in a URL, header, body or log message:
  - `{{payload}}` is the trigger data.
  - `{{prev}}` is the output of the previous step.
- **Run history** — the last 50 runs are shown per workflow, with status, time and output of each step. An open run history stays open while the page updates.

## Try it in one minute

1. Press **New workflow**.
2. Name it `Test`. Keep the trigger on **Webhook**.
3. In step 1, set the URL to `https://httpbin.org/get` and press **Save workflow**.
4. Press **Run**. Open the run history and check that the step says `success`.

To trigger it from another machine or tool, send a POST to the webhook link the page shows:

```bash
curl -X POST http://localhost:3001/api/hooks/<workflow-id> \
  -H "Content-Type: application/json" \
  -d '{"hello":"world"}'
```

## Design

The page follows the design system made with the UI UX Pro Max skill (https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) for a developer automation dashboard:

- **Style:** Dark Mode (OLED) with a night-slate palette and green, red and amber status colors.
- **Fonts:** Fira Code for headings, names and code; Fira Sans for body text. Font files are in `public/fonts`, so the app needs no internet to look right.
- **Details:** SVG icons, visible keyboard focus, reduced motion support, layouts for 375 px to 1440 px, and a live status message for screen readers.

## API

| Method | Path | Use |
| --- | --- | --- |
| GET | `/api/workflows` | List workflows |
| POST | `/api/workflows` | Create one |
| PUT | `/api/workflows/:id` | Update or enable/disable |
| DELETE | `/api/workflows/:id` | Delete |
| POST | `/api/workflows/:id/run` | Run now |
| POST | `/api/hooks/:id` | Webhook trigger |
| GET | `/api/runs?workflowId=` | Run history |

## Limits of this starter

- No user accounts or login. Do not expose it to the internet as is.
- No secrets manager. Do not put private API keys in headers yet.
- Workflows run in the server process. One crash stops all schedules.
- Any webhook URL can be called by anyone who has it.
- A webhook link uses `localhost`, so only your computer can call it. To let other machines call it, put the app behind a public URL or a tunnel.

## Good next steps

1. Add login and per-user workflows.
2. Add a secret store for API keys.
3. Move the runner to a job queue.
4. Add more step types: wait, filter, branch, code step.
5. Add a retry policy and failure alerts.
