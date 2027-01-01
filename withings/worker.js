/**
 * Withings sync service for Cardio & VO2
 * A tiny Cloudflare Worker that:
 *   1. /auth     -> redirects you to Withings to authorize the app
 *   2. /callback -> stores your access tokens in Workers KV
 *   3. /api/measurements -> returns your latest resting HR, sleep and weight
 *                          (called by the app's "Sync now" button and the
 *                          automatic sync on app open)
 *
 * Setup: see withings/README.md in this repository.
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};
const AUTHORIZE_URL = "https://account.withings.com/oauth2_user/authorize2";
const TOKEN_URL = "https://account.withings.com/oauth2/token";
const API = "https://wbsapi.withings.net";
const SCOPES = "user.info,user.metrics,user.activity,user.sleepevents";

function jerr(msg, status) {
  return new Response(JSON.stringify({ error: msg }), { status: status || 400, headers: { ...CORS, "Content-Type": "application/json" } });
}
function jok(data) {
  return new Response(JSON.stringify(data), { headers: { ...CORS, "Content-Type": "application/json" } });
}
function isoDay(sec) { return new Date(sec * 1000).toISOString().slice(0, 10); }

async function getTokens(env) {
  const raw = await env.WITHINGS_KV.get("tokens");
  if (!raw) throw new Error("Not connected yet: open /auth in a browser first");
  let t = JSON.parse(raw);
  if (t.expires_at && Date.now() / 1000 > t.expires_at - 60) {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: env.WITHINGS_CLIENT_ID,
      client_secret: env.WITHINGS_CLIENT_SECRET,
      refresh_token: t.refresh_token,
    });
    const r = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    const d = await r.json();
    if (!d.access_token) throw new Error("Token refresh failed: reconnect via /auth");
    t = { ...d, expires_at: Math.floor(Date.now() / 1000) + (d.expires_in || 10800) };
    await env.WITHINGS_KV.put("tokens", JSON.stringify(t));
  }
  return t;
}

// Body measurements: type 1 = weight (kg), type 11 = heart pulse (bpm)
async function fetchMeasures(tokens, startSec) {
  const params = new URLSearchParams({
    action: "getmeas",
    access_token: tokens.access_token,
    meastype: "1,11",
    startdate: String(startSec),
    enddate: String(Math.floor(Date.now() / 1000)),
  });
  const r = await fetch(API + "/measure?" + params);
  const d = await r.json();
  if (d.status !== 0) throw new Error("Withings measure API error " + d.status);
  const weight = {}, rhr = {};
  ((d.body && d.body.measuregrps) || []).forEach((g) => {
    (g.measures || []).forEach((m) => {
      const val = m.value * Math.pow(10, m.unit);
      const day = isoDay(g.date);
      if (m.type === 1 && val > 20 && val < 400) {
        if (!weight[day] || g.date >= weight[day].t) weight[day] = { t: g.date, v: Math.round(val * 10) / 10 };
      }
      if (m.type === 11 && val > 30 && val < 130) {
        if (!rhr[day] || g.date >= rhr[day].t) rhr[day] = { t: g.date, v: Math.round(val) };
      }
    });
  });
  return { weight, rhr };
}

// Sleep: v2/sleep getsummary, asleepduration = total sleep time in seconds
async function fetchSleep(tokens, startSec) {
  const params = new URLSearchParams({
    action: "getsummary",
    access_token: tokens.access_token,
    data_fields: "asleepduration,sleepingduration",
    startdate: String(startSec),
    enddate: String(Math.floor(Date.now() / 1000)),
  });
  const r = await fetch(API + "/v2/sleep?" + params);
  const d = await r.json();
  if (d.status !== 0) throw new Error("Withings sleep API error " + d.status);
  const sleep = {};
  ((d.body && d.body.series) || []).forEach((s) => {
    const data = s.data || {};
    const sec = data.asleepduration || data.sleepingduration || 0;
    if (sec > 600) {
      const day = s.date || isoDay(s.startdate);
      const min = Math.round(sec / 60);
      if (!sleep[day] || min > sleep[day]) sleep[day] = min;
    }
  });
  return sleep;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    // Step 1: send the user to Withings to authorize
    if (url.pathname === "/auth") {
      const state = crypto.randomUUID();
      await env.WITHINGS_KV.put("state:" + state, "1", { expirationTtl: 600 });
      const p = new URLSearchParams({
        response_type: "code",
        client_id: env.WITHINGS_CLIENT_ID,
        scope: SCOPES,
        state: state,
        redirect_uri: url.origin + "/callback",
      });
      return Response.redirect(AUTHORIZE_URL + "?" + p.toString(), 302);
    }

    // Step 2: Withings sends the user back with a code; exchange it for tokens
    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      if (!code) return jerr("Missing authorization code");
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: env.WITHINGS_CLIENT_ID,
        client_secret: env.WITHINGS_CLIENT_SECRET,
        code: code,
        redirect_uri: url.origin + "/callback",
      });
      const r = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
      const d = await r.json();
      if (!d.access_token) {
        return new Response("Withings connect failed: " + (d.error || JSON.stringify(d)), { status: 400, headers: CORS });
      }
      await env.WITHINGS_KV.put("tokens", JSON.stringify({ ...d, expires_at: Math.floor(Date.now() / 1000) + (d.expires_in || 10800) }));
      const target = env.APP_URL || url.origin + "/done";
      return Response.redirect(target + (target.includes("?") ? "&" : "?") + "withings=connected", 302);
    }

    // Simple success page if APP_URL is not set
    if (url.pathname === "/done") {
      return new Response(
        "<html><body style='font-family:sans-serif;padding:40px'><h2>✅ Withings connected</h2><p>Go back to the Cardio &amp; VO2 app and press <b>Sync now</b>.</p></body></html>",
        { headers: { ...CORS, "Content-Type": "text/html" } }
      );
    }

    // Step 3: data endpoint used by the app (protect with the SYNC_TOKEN)
    if (url.pathname === "/api/measurements") {
      if (!env.SYNC_TOKEN || url.searchParams.get("token") !== env.SYNC_TOKEN) {
        return jerr("Invalid or missing token", 401);
      }
      try {
        const days = Math.min(120, Math.max(1, parseInt(url.searchParams.get("days") || "90")));
        const startSec = Math.floor(Date.now() / 1000) - days * 86400;
        const tokens = await getTokens(env);
        const [meas, sleep] = await Promise.all([fetchMeasures(tokens, startSec), fetchSleep(tokens, startSec)]);
        return jok({
          rhr: Object.entries(meas.rhr).map(([date, v]) => ({ date: date, bpm: v.v })),
          weight: Object.entries(meas.weight).map(([date, v]) => ({ date: date, weight: v.v })),
          sleep: Object.entries(sleep).map(([date, min]) => ({ date: date, sleep: min })),
        });
      } catch (e) {
        return jerr(e.message || "Sync failed", 500);
      }
    }

    return new Response("Withings sync service. See withings/README.md in the cardio-vo2-tracker repo.", { headers: CORS });
  },
};
