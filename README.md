# ❄️ Snow Globe Office

**My AI team lives in a snow globe on a Fly.io Sprite.**

Give the team a task. The project manager splits it; a researcher, an engineer
and a reviewer work in parallel (visible live in the office UI); the finished
report is committed to GitHub and an issue is opened — all through a
**Sprites connector**, so **the GitHub token never enters the Sprite**.

Built for Fly.io Hack-mas (Dec 26 2026 – Jan 1 2027).

## How it works

```
Browser ──> Sprite: node server.mjs (zero dependencies, port 8080)
              ├─ Office UI: 4 employees, live status + speech bubbles
              ├─ PM splits task → researcher / engineer / reviewer in parallel
              ├─ Reviewer checks env: no GitHub token present
              └─ GitHub API ──> connector gateway ──> api.github.com
                                   (gateway attaches the credential;
                                    this process sends no Authorization header)
```

Connector discovery inside the Sprite (per Fly.io docs):
1. `GITHUB_GATEWAY_BASE_URL` env override, else
2. `sprite-env connectors find github --json` → `connector.gateway_base_url`, else
3. `GET http://sprite.internal/v1/gateway/list?provider=github`, else
4. unauthenticated `api.github.com` (local dev only, read-only).

## Task types

- **Repo audit** (default; the live-data demo path) — reads a repo's
  metadata, open issues and recent commits through the connector, files
  an audit report.
- **Research report** — structured markdown report on a topic, filed to GitHub.
- **Daily brief** — team activity summary, filed to GitHub.

Reports land in `reports/` in the `99jcf/snow-globe-office` repo (auto-created
via the connector on first run if missing), each with a companion issue.
If GitHub filing ever fails, the report is saved locally and the UI says why —
the demo never dies.

## Abuse protection (public demo)

Safe to expose publicly; every limit is env-tunable:

| Env | Default | Meaning |
|---|---|---|
| `DEMO_PASSCODE` | unset (open) | If set, dispatching a task requires this passcode (`x-demo-passcode` header or the UI field). Turn it on for the public demo window. |
| `RATE_LIMIT_TASKS_PER_MINUTE` | `3` | Task dispatches per IP per minute (failed passcodes count too). |
| `RATE_LIMIT_GLOBAL_TASKS_PER_MINUTE` | `10` | Task dispatches across all IPs per minute. |
| `MAX_CONCURRENT_TASKS` | `1` | Tasks running at once (serial: shared employee state, one filing path). |
| `MAX_QUEUED_TASKS` | `5` | Tasks waiting; beyond this, dispatch returns 429. |
| `TRUST_PROXY` | unset | Set to `1` only behind a proxy you control (e.g. Fly's proxy on the public Sprite URL), to rate-limit on `Fly-Client-IP` / `X-Forwarded-For` instead of the shared proxy socket IP. Each dispatch logs `dispatch ip=… trustProxy=… flyClientIp=… xff=…` so you can verify real client IPs arrive — see DEPLOY.md "Client-IP check". |

Also enforced: 8 KB request-body cap, topic ≤200 chars with no
control/HTML characters, `repo` must look like `owner/name`, issue title
≤120 chars / body ≤8000 chars, report ≤16000 chars, all user/GitHub text
HTML-escaped in the UI and report, `/api/state` never exposes the
connector gateway URL, and the unauthenticated public fallback is never
cached (the connector is re-probed every 15 s until it appears).

## Optional model

Set `MODEL_API_URL` (OpenAI-compatible base), `MODEL_API_KEY`, `MODEL_NAME`
to have summaries written by a model. Without them a deterministic rule
engine formats the findings — no key required to run.

## Run locally

```sh
node server.mjs          # http://localhost:8080
node test.mjs            # end-to-end self-test with a mock connector gateway
```

## Security demo point

Click **“Check env for GitHub token”** in the UI, or in the Sprite run
`env | grep -i github` — nothing. Yet the team just committed to GitHub.
The connector holds the credential outside the sandbox; access policy is
scoped by Sprite name prefix (`snow-globe-office`).
