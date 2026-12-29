# Example workflows

Import a file with the **Import** button in the page, or with the CLI:

```bash
automate import examples/daily-report.yaml
```

| File | Trigger | Shows |
| --- | --- | --- |
| `daily-report.yaml` | schedule, weekdays at 09:00 | HTTP step with retries and a template that reads JSON fields (`{{prev.slideshow.title}}`). |
| `github-webhook-hmac.yaml` | webhook with HMAC-SHA256 | Signature check, an if/else filter on `{{payload.ref}}`. **Save the secret `GITHUB_WEBHOOK_SECRET` first and enable the workflow after that.** |
| `order-pipeline.yaml` | webhook with a bearer token | Code step, filter, nested HTTP with retries, loop, delay and failure alerts. **Save secrets `ORDER_HOOK_TOKEN` and `SALES_TOKEN` first.** Change the alert URL to your own. |

Notes:

- Secrets are not in the files, only their names. A step that uses a missing secret fails with `Secret "NAME" is not set` until you save it in **Secrets**.
- `order-pipeline.yaml` posts to `https://httpbin.org/post` as a stand-in for your real API. The HTTP step there has `continueOnError: true`, so the example still runs if you have no `SALES_TOKEN`.
- `github-webhook-hmac.yaml` and `order-pipeline.yaml` call a sample alert URL. Change it or turn alerts off before you use them for real.
- Local test helper: to call a workflow's own webhook from a workflow, see the `workflow` step type in the README.
