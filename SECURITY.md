# Security

## Report a problem

Please do not open a public issue for a security problem. Use the repository's private vulnerability reporting (Security tab, "Report a vulnerability") or contact the maintainer listed on the profile. Tell us what you found, how to repeat it, and what an attacker could do. We will answer as soon as we can and credit you in the fix if you want.

## How the server is built to be safe

- **Secrets at rest**: AES-256-GCM with a random IV and AAD. The key is `MASTER_KEY` or `data/master.key` (mode 0600). Values never go back through the API, are masked as `***` in run output, errors and alert texts, and are not written into exports.
- **Passwords**: scrypt (N=16384, r=8, p=1) with a random salt; compare is constant-time.
- **Sessions**: random 32-byte token, only its SHA-256 hash is stored, HttpOnly + SameSite=Lax cookie, `Secure` when the request came over HTTPS. Logout and user deletion remove sessions.
- **Login rate limit**: wrong passwords are counted in memory per IP and email (`LOGIN_MAX_ATTEMPTS`, default 5) and per client IP across all emails (`LOGIN_MAX_IP_ATTEMPTS`, default 20). After a limit is reached in `LOGIN_WINDOW_SECONDS` (default 900), login returns 429 with `Retry-After`, even for the right password. The IP comes from the TCP connection address, not `X-Forwarded-For`, so a client cannot spoof it. A correct login clears the email count only.
- **API keys**: random `ap_...` token, only the hash is stored, shown once, can be revoked. A deleted user's keys stop working.
- **CSRF**: cookie-authenticated requests that change data are blocked when the `Origin` header names another host.
- **Webhook auth**: constant-time compares; HMAC-SHA256 over the raw body; optional timestamp tolerance; missing secret means 409, never open.
- **SSRF guard**: HTTP steps, redirects and alert channels check the scheme, reject credentials in URLs, resolve DNS and block loopback, private, link-local (including cloud metadata), CGNAT, multicast and reserved ranges, plus IPv6 local/link-local/unique-local and IPv4-mapped forms. Every redirect hop is checked again. `ALLOW_PRIVATE_NETWORKS=1` turns the guard off.
- **Code step**: runs in a Worker thread with `env: {}` and memory limits, inside a `vm` context without `require`, `process`, timers or network helpers, with a timeout.
- **Limits**: payload size, response size, stored output size, step counts, nesting depth, loop iterations, run history and version history are all capped. Import, export and saves reject unknown shapes and header keys that could pollute prototypes (`__proto__`, `constructor`, `prototype`).
- **Rate limits**: login, API and webhook calls are limited in memory per client IP (`LOGIN_MAX_ATTEMPTS`, `LOGIN_MAX_IP_ATTEMPTS`, `API_RATE_LIMIT`, `HOOK_RATE_LIMIT`). A blocked call returns 429 with `Retry-After`. Login uses the TCP address, not `X-Forwarded-For`; API and webhook limits use the TCP address too. `/api/health` is not limited.
- **Headers and origin**: responses send a Content-Security-Policy, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`. No CORS allow header is sent, and browser requests to `/api/*` with a foreign `Origin` get 403. Public webhook paths stay callable from other origins.
- **Binding**: the desktop app starts its local backend on `127.0.0.1` on a free port, so other machines cannot reach it. A direct server start (`npm start`) also defaults to `127.0.0.1`; set `HOST=0.0.0.0` only when needed, with `AUTH_REQUIRED=1` and TLS in front.
- **Desktop window**: Electron runs with Node integration off, context isolation on and sandbox on. New windows and navigation to other addresses are blocked, and permission requests are denied. The window only loads the local backend on `127.0.0.1`.
- **Data files**: the data folder is owner-only (0700). `app.db` and `master.key` are owner-only (0600), and the server sets its file creation mask to 0077 so WAL files are private too.
- **Headers**: Express `x-powered-by` is off; responses are JSON; unknown API paths return JSON 404.

## What is not protected

- **The code step is not a hard sandbox.** A `vm` context inside a worker is strong against mistakes and casual scripts, not against a determined attacker. Give editor accounts only to people you trust with running code on the host. If you need untrusted code, run the app on a separate locked-down machine or account.
- **DNS rebinding**: the guard checks the address before connecting, but a hostile DNS name could return a different address between the check and the connect. Do not give untrusted workflow authors a path to sensitive internal services.
- **Distributed attacks, proxies and restarts**: the rate-limit counters are in memory per server, so a restart clears them, and many IPs can send traffic in parallel. Behind a reverse proxy, all clients share the proxy's address for the per-IP counts. Put a reverse proxy rate limit in front of a public server.
- **Local mode** (`AUTH_REQUIRED=0`) has no login. It is for your own machine. The default bind address is `127.0.0.1`; do not set `HOST=0.0.0.0` without `AUTH_REQUIRED=1`.
- **Secrets in URLs**: a secret inside an alert URL or HTTP URL is sent to that host (that is the point), and may show up in that service's logs. Prefer headers when the service supports them.

## Hardening checklist for a public deployment

1. `AUTH_REQUIRED=1`, a strong admin password, and a reverse proxy rate limit in front.
2. A fixed `MASTER_KEY` kept outside the data volume backup if you like, or a protected `master.key`.
3. HTTPS in front (Caddy, Nginx, a tunnel) and `PUBLIC_BASE_URL=https://...`.
4. Leave `ALLOW_PRIVATE_NETWORKS` unset unless you control every editor account.
5. Run as a normal user account (the desktop app does not need admin rights).
6. Back up `app.db` and the key (in `%APPDATA%\automation-project` for the desktop app); keep both private.
7. Update Node.js with security releases; watch `npm audit`.
