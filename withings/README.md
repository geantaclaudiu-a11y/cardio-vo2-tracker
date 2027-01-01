# Withings auto-sync setup

This small free service links your Withings account to the Cardio & VO2 app. You deploy it once (about 10 minutes); after that the app pulls your resting HR, sleep and weight automatically when you open it, and via **Settings → Sync now**.

Why it's needed: Withings only allows account access through OAuth from a server. The app itself is a static page on your phone, so this tiny Cloudflare Worker acts as the bridge. Your data flows Withings → this service → your phone, and nowhere else.

## 1. Deploy the service (free)

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up).

```bash
npm install -g wrangler     # or: npx wrangler
wrangler login
mkdir withings-sync && cd withings-sync
# copy worker.js from this folder into the directory
wrangler kv namespace create WITHINGS_KV   # note the printed id
```

Create a `wrangler.toml` in that directory:

```toml
name = "withings-sync"
main = "worker.js"
compatibility_date = "2024-06-01"

[[kv_namespaces]]
binding = "WITHINGS_KV"
id = "<the id printed above>"

[vars]
APP_URL = "https://geantaclaudiu-a11y.github.io/cardio-vo2-tracker/"
```

Set the secrets:

```bash
wrangler secret put WITHINGS_CLIENT_ID      # paste from step 2
wrangler secret put WITHINGS_CLIENT_SECRET  # paste from step 2
wrangler secret put SYNC_TOKEN              # invent a long random string, e.g. from openssl rand -hex 24
wrangler deploy
```

Note your worker URL, e.g. `https://withings-sync.yourname.workers.dev`.

## 2. Register a Withings app (free)

1. Go to <https://developer.withings.com> and create a developer account (same login as your Withings account).
2. Create a new app ("Create app"). For the callback URL enter:
   `https://withings-sync.yourname.workers.dev/callback`
   (your worker URL + `/callback` — deploy the worker first if you haven't yet).
3. Copy the **Client ID** and **Consumer Secret** into the two `wrangler secret put` commands above (redeploy is not needed for secrets).

## 3. Connect the app

On your phone, in Cardio & VO2: **Settings → Withings account**:

1. Paste the worker URL and the SYNC_TOKEN you invented, press **Save**.
2. Press **Connect account** → log in at Withings and authorize.
3. You'll be sent back to the app. Press **Sync now**.

Done. From now on the app syncs automatically on open (at most once every 6 hours).

## Notes

- No data is stored by the service beyond your own Withings tokens in your own Cloudflare KV (and never your health data itself; it is fetched fresh on each sync).
- The worker calls Withings' documented endpoints (`measure?action=getmeas` for weight and heart pulse, `v2/sleep?action=getsummary` for sleep). If Withings ever changes response formats, the mapping functions at the top of `worker.js` are the place to adjust.
- The CSV import (Settings → Withings CSV import) continues to work and needs no setup.
