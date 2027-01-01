# Keep-alive cron job

Free-tier hosts (Render, Railway, …) sleep a service that gets no traffic.
When the API sleeps, the app shows *"Cannot reach the server"* until someone
opens it again. This repo keeps the API awake two ways:

## 1. External cron → `GET /api/cron/keepalive`

An **unauthenticated, near-zero-cost** endpoint made for schedulers:

```
https://<your-api-host>/api/cron/keepalive
```

It returns `{ "ok": true, "service": "tindahan-ko", "now": …, "uptime_s": … }`.

### cron-job.org setup

1. Sign in at <https://cron-job.org> → **Create job**.
2. **URL**: `https://<your-api-host>/api/cron/keepalive`
3. **Schedule**: every **10 minutes** (5 minutes is also fine).
4. **Request method**: `GET` · save, then hit **Run now** once to test
   (the job history should show HTTP 200).

Any other pinger works the same — UptimeRobot, Better Uptime, a GitHub
Actions `schedule:` workflow — the only requirement is a `GET` to that URL.

> Replace `<your-api-host>` with the real public address of the **server**
> (not the Vercel frontend). Check `server/.env` → `CLIENT_URL` for the
> domain pair you deployed.

## 2. In-process database check

While the process is alive it also pings Postgres on an interval and logs:

```
[keepalive] db ok (3ms)
```

If the database drops, you'll see `[keepalive] db error: …` in the logs
*before* a cashier ever hits "Failed to fetch".

| Env var | Default | Meaning |
| --- | --- | --- |
| `KEEPALIVE_ENABLED` | on | set to `false` to disable the interval |
| `KEEPALIVE_INTERVAL_MS` | `600000` (10 min) | minimum `60000` (1 min) |

The interval keeps the **process** healthy; the external cron is what wakes a
**sleeping** host — you need the external ping for the latter.
