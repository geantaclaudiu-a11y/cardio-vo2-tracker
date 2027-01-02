/**
 * Withings sync service for Cardio & VO2 (v14)
 * - All Withings data calls via POST form-encoded (documented style)
 * - /debug?token=... endpoint: plain-text step-by-step diagnostic report
 * Syncs: resting HR, sleep, weight (90d), daily steps (7d), workouts (30d).
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};
const AUTHORIZE_URL = "https://account.withings.com/oauth2_user/authorize2";
const TOKEN_URL = "https://wbsapi.withings.net/v2/oauth2";
const API = "https://wbsapi.withings.net";
const SCOPES = "user.info,user.metrics,user.activity,user.sleepevents";
// Sync lock: accepts the sync token by SHA-256 fingerprint (no dependency on dashboard/secret values)
const SYNC_TOKEN_HASHES = ["4bf7d958552c50040bf6f246d509711f61e40216c43c4fe427fbce961403bb36", "8660a85cc1562d63e6c350a48e6a37ba077d0b0bcdcdbfcb7a76c8f3e933cdd9"];

function jerr(msg, status) {
  return new Response(JSON.stringify({ error: msg }), { status: status || 400, headers: { ...CORS, "Content-Type": "application/json" } });
}
function jok(data) {
  return new Response(JSON.stringify(data), { headers: { ...CORS, "Content-Type": "application/json" } });
}
function txt(s) {
  return new Response(s, { headers: { ...CORS, "Content-Type": "text/plain" } });
}
function isoDay(sec) { return new Date(sec * 1000).toISOString().slice(0, 10); }
function ymd(d) { return d.toISOString().slice(0, 10); }
function cfg(env) {
  return {
    client_id: (env.WITHINGS_CLIENT_ID || "").trim(),
    client_secret: (env.WITHINGS_CLIENT_SECRET || "").trim(),
    sync_token: (env.SYNC_TOKEN || "").trim(),
  };
}
async function tokenOk(given, envSyncToken) {
  if (envSyncToken && given === envSyncToken) return true;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(given));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return SYNC_TOKEN_HASHES.includes(hex);
  } catch (e) { return false; }
}
async function parseJson(r, what) {
  const raw = await r.text();
  try { return JSON.parse(raw); } catch (e) {
    throw new Error(what + " returned non-JSON (HTTP " + r.status + "): " + raw.slice(0, 200));
  }
}
async function apiPost(path, params, what) {
  const r = await fetch(API + path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: params });
  const d = await parseJson(r, what);
  if (d.status !== 0) throw new Error(what + " error " + d.status + ": " + JSON.stringify(d).slice(0, 250));
  return d;
}

async function getTokens(env) {
  const raw = await env.WITHINGS_KV.get("tokens");
  if (!raw) throw new Error("Not connected yet: open /auth in a browser first");
  let t = JSON.parse(raw);
  const c = cfg(env);
  if (t.expires_at && Date.now() / 1000 > t.expires_at - 60) {
    const body = new URLSearchParams({
      action: "requesttoken",
      grant_type: "refresh_token",
      client_id: c.client_id,
      client_secret: c.client_secret,
      refresh_token: t.refresh_token,
    });
    const r = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    const d = await parseJson(r, "Token refresh");
    const b = d.body || {};
    if (d.status !== 0 || !b.access_token) throw new Error("Token refresh failed: " + JSON.stringify(d).slice(0, 250));
    t = { ...b, expires_at: Math.floor(Date.now() / 1000) + (b.expires_in || 10800) };
    await env.WITHINGS_KV.put("tokens", JSON.stringify(t));
  }
  return t;
}

const CACHE_KEY = "cache:measurements";
const CACHE_MAX_AGE = 11 * 3600; // seconds; crons run 4x/day

async function buildPayload(env) {
  const days = 90;
  const startSec = Math.floor(Date.now() / 1000) - days * 86400;
  const tokens = await getTokens(env);
  const parts = {};
  const partial = [];
  const tasks = [
    ["meas", () => fetchMeasures(tokens, startSec)],
    ["sleep", () => fetchSleep(tokens, startSec)],
    ["steps", () => fetchSteps(tokens, Math.floor(Date.now() / 1000) - 7 * 86400)],
    ["workouts", () => fetchWorkouts(tokens, Math.floor(Date.now() / 1000) - 30 * 86400)],
    ["hrv", () => fetchHrv(tokens, Math.floor(Date.now() / 1000) - 7 * 86400)],
    ["intraday", () => fetchIntraday(tokens, 2)],
  ];
  const results = await Promise.allSettled(tasks.map(([, fn]) => fn()));
  results.forEach((r, i) => {
    if (r.status === "fulfilled") parts[tasks[i][0]] = r.value;
    else partial.push(tasks[i][0] + ": " + String(r.reason && r.reason.message || r.reason).slice(0, 120));
  });
  const meas = parts.meas || { rhr: {}, weight: {} };
  const sleep = parts.sleep || {};
  return {
    rhr: Object.entries(meas.rhr).map(([date, v]) => ({ date: date, bpm: v.v })),
    weight: Object.entries(meas.weight).map(([date, v]) => ({ date: date, weight: v.v })),
    sleep: Object.entries(sleep).map(([date, v]) => ({ date: date, sleep: v.min, hrMin: v.hrMin || 0, deep: v.deep || 0, light: v.light || 0, rem: v.rem || 0, wake: v.wake || 0, eff: v.eff || 0, bed: v.bed || 0, start: v.start || 0, end: v.end || 0 })),
    steps: Object.entries(parts.steps || {}).map(([date, s]) => ({ date: date, steps: s.steps || 0, meters: s.meters || 0, kcal: s.kcal || 0, totKcal: s.totKcal || 0, activeMin: s.activeMin || 0 })),
    workouts: parts.workouts || [],
    hrv: parts.hrv || [],
    intraday: parts.intraday || [],
    partial: partial,
  };
}

async function cachedPayload(env) {
  const raw = await env.WITHINGS_KV.get(CACHE_KEY);
  if (raw) {
    try {
      const c = JSON.parse(raw);
      if (c.t > Date.now() / 1000 - CACHE_MAX_AGE && !(c.d && c.d.partial && c.d.partial.length)) return c.d;
    } catch (e) {}
  }
  return null;
}

// Body measurements: type 1 = weight (kg), type 11 = heart pulse (bpm)
async function fetchMeasures(tokens, startSec, endSec) {
  const d = await apiPost("/measure", new URLSearchParams({
    action: "getmeas",
    access_token: tokens.access_token,
    meastype: "1,11",
    startdate: String(startSec),
    enddate: String(endSec || Math.floor(Date.now() / 1000)),
  }), "Measure API");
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
async function fetchSleep(tokens, startSec, endSec) {
  const d = await apiPost("/v2/sleep", new URLSearchParams({
    action: "getsummary",
    access_token: tokens.access_token,
    data_fields: "asleepduration,sleepingduration,hr_min,deepsleepduration,lightsleepduration,remsleepduration,wakeupduration,sleep_efficiency,total_timeinbed",
    startdateymd: ymd(new Date((startSec - 86400) * 1000)),
    enddateymd: ymd(new Date((endSec || Math.floor(Date.now() / 1000)) * 1000)),
  }), "Sleep API");
  const sleep = {};
  ((d.body && d.body.series) || []).forEach((s) => {
    const data = s.data || {};
    const sec = data.asleepduration || data.sleepingduration || 0;
    if (sec > 600) {
      const day = s.date || isoDay(s.startdate);
      const min = Math.round(sec / 60);
      const d2 = s.data || {};
      const rec = {
        min: min,
        start: s.startdate || 0,
        end: s.enddate || 0,
        hrMin: Math.round(d2.hr_min || 0),
        deep: Math.round((d2.deepsleepduration || 0) / 60),
        light: Math.round((d2.lightsleepduration || 0) / 60),
        rem: Math.round((d2.remsleepduration || 0) / 60),
        wake: Math.round((d2.wakeupduration || 0) / 60),
        eff: Math.round(d2.sleep_efficiency || 0),
        bed: Math.round((d2.total_timeinbed || 0) / 60),
      };
      if (!sleep[day] || min > sleep[day].min) sleep[day] = rec;
    }
  });
  return sleep;
}

// Daily steps: v2/measure getactivity
async function fetchSteps(tokens, startSec, endSec) {
  const d = await apiPost("/v2/measure", new URLSearchParams({
    action: "getactivity",
    access_token: tokens.access_token,
    startdateymd: ymd(new Date(startSec * 1000)),
    enddateymd: ymd(new Date((endSec || Math.floor(Date.now() / 1000)) * 1000)),
    data_fields: "steps,distance,calories,totalcalories,active",
  }), "Activity API");
  const steps = {};
  ((d.body && d.body.activities) || []).forEach((a) => {
    steps[a.date] = {
      steps: a.steps || 0,
      meters: Math.round(a.distance || 0),
      kcal: Math.round(a.calories || 0),
      totKcal: Math.round(a.totalcalories || 0),
      activeMin: Math.round(a.active || 0),
    };
  });
  return steps;
}

// Nightly HRV: /v2/sleep get, rmssd samples averaged per day
async function fetchHrv(tokens, startSec, endSec) {
  const d = await apiPost("/v2/sleep", new URLSearchParams({
    action: "get",
    access_token: tokens.access_token,
    data_fields: "rmssd",
    startdate: String(startSec),
    enddate: String(endSec || Math.floor(Date.now() / 1000)),
  }), "HRV API");
  const hrv = {};
  ((d.body && d.body.series) || []).forEach((s) => {
    const rm = s.data && s.data.rmssd;
    if (rm > 5) {
      const day = s.date || isoDay(s.startdate);
      if (!hrv[day]) hrv[day] = { n: 0, sum: 0 };
      hrv[day].n++; hrv[day].sum += rm;
    }
  });
  return Object.entries(hrv).map(([date, v]) => ({ date: date, rmssd: Math.round((v.sum / v.n) * 10) / 10 }));
}

// Intraday heart rate: v2/measure getintradayactivity, aggregated per hour
async function fetchIntraday(tokens, days) {
  const out = [];
  let offset = 0, more = true, guard = 0;
  const hours = {};
  while (more && guard++ < 20) {
    const d = await apiPost("/v2/measure", new URLSearchParams({
      action: "getintradayactivity",
      access_token: tokens.access_token,
      startdate: String(Math.floor(Date.now() / 1000) - days * 86400),
      enddate: String(Math.floor(Date.now() / 1000)),
      data_fields: "heart_rate",
      offset: String(offset),
    }), "Intraday API");
    const b = d.body || {};
    let series = [];
    if (b.series) series = Array.isArray(b.series) ? b.series : [b.series];
    series.forEach((s) => {
      const hr = (s.data && s.data.heart_rate) || 0;
      if (hr > 30 && s.startdate) {
        const hk = Math.floor(s.startdate / 3600) * 3600;
        if (!hours[hk]) hours[hk] = { h: hk, n: 0, sum: 0, min: 999, max: 0 };
        const o = hours[hk];
        o.n++; o.sum += hr;
        if (hr < o.min) o.min = hr;
        if (hr > o.max) o.max = hr;
      }
    });
    more = b.more === true || b.more === 1;
    offset = b.offset || 0;
  }
  return Object.values(hours).map((o) => ({ h: o.h, avg: Math.round(o.sum / o.n), min: o.min, max: o.max })).sort((a, b2) => a.h - b2.h);
}

// Workouts: v2/measure getworkouts (paginated)
async function fetchWorkouts(tokens, startSec, endSec) {
  const out = [];
  let offset = 0, more = true, guard = 0;
  while (more && guard++ < 20) {
    const d = await apiPost("/v2/measure", new URLSearchParams({
      action: "getworkouts",
      access_token: tokens.access_token,
      startdateymd: ymd(new Date(startSec * 1000)),
      enddateymd: ymd(new Date((endSec || Math.floor(Date.now() / 1000)) * 1000)),
      data_fields: "duration,calories,hr_average,hr_min,steps,distance",
      offset: String(offset),
    }), "Workouts API");
    const b = d.body || {};
    let series = [];
    if (b.series) series = Array.isArray(b.series) ? b.series : [b.series];
    series.forEach((s) => {
      const data = s.data || {};
      out.push({
        id: (s.date * 100000) + (data.duration || 0),
        category: s.category,
        date: s.date,
        duration: data.duration || 0,
        calories: data.calories || 0,
        hr: data.hr_average || 0,
        hrMin: data.hr_min || 0,
        steps: data.steps || 0,
      });
    });
    more = b.more === true || b.more === 1;
    offset = b.offset || 0;
  }
  return out;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        const d = await buildPayload(env);
        await env.WITHINGS_KV.put(CACHE_KEY, JSON.stringify({ t: Math.floor(Date.now() / 1000), d: d }));
      } catch (e) {
        // next cron retries; nothing to surface
      }
    })());
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const c = cfg(env);

    if (url.pathname === "/auth") {
      if (!c.client_id) return jerr("WITHINGS_CLIENT_ID is not set: add it in Settings -> Variables and Secrets", 500);
      const state = crypto.randomUUID();
      await env.WITHINGS_KV.put("state:" + state, "1", { expirationTtl: 600 });
      const p = new URLSearchParams({
        response_type: "code",
        client_id: c.client_id,
        scope: SCOPES,
        state: state,
        redirect_uri: url.origin + "/callback",
      });
      return Response.redirect(AUTHORIZE_URL + "?" + p.toString(), 302);
    }

    if (url.pathname === "/callback") {
      const errParam = url.searchParams.get("error");
      if (errParam) return jerr("Withings authorization failed: " + errParam + " (" + (url.searchParams.get("error_description") || "") + ")");
      const code = url.searchParams.get("code");
      if (!code) return jerr("Missing authorization code");
      if (!env.WITHINGS_KV) return jerr("KV binding missing: add a binding named WITHINGS_KV, then Deploy", 500);
      try {
        const body = new URLSearchParams({
          action: "requesttoken",
          grant_type: "authorization_code",
          client_id: c.client_id,
          client_secret: c.client_secret,
          code: code,
          redirect_uri: url.origin + "/callback",
        });
        const r = await fetch(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
        const d = await parseJson(r, "Token exchange");
        const b = d.body || {};
        if (d.status !== 0 || !b.access_token) {
          return new Response("Withings connect failed (HTTP " + r.status + "): " + JSON.stringify(d).slice(0, 400), { status: 400, headers: CORS });
        }
        await env.WITHINGS_KV.put("tokens", JSON.stringify({ ...b, expires_at: Math.floor(Date.now() / 1000) + (b.expires_in || 10800) }));
        const target = env.APP_URL || url.origin + "/done";
        return Response.redirect(target + (target.includes("?") ? "&" : "?") + "withings=connected", 302);
      } catch (e) {
        return new Response("Callback error: " + (e.message || e), { status: 500, headers: CORS });
      }
    }

    if (url.pathname === "/done") {
      return new Response(
        "<html><body style='font-family:sans-serif;padding:40px'><h2>\u2705 Withings connected</h2><p>Go back to the Cardio &amp; VO2 app and press <b>Sync now</b>.</p></body></html>",
        { headers: { ...CORS, "Content-Type": "text/html" } }
      );
    }

    // Plain-text diagnostic report (same pipeline as the sync, step by step)
    if (url.pathname === "/debug") {
      if (!(await tokenOk(url.searchParams.get("token") || "", c.sync_token))) {
        return jerr("Invalid or missing token", 401);
      }
      const lines = ["=== withings-sync v14 debug ==="];
      const report = (ok, name, info) => lines.push((ok ? "OK   " : "FAIL ") + name + (info ? ": " + info : ""));
      report(true, "env", "client_id set: " + !!c.client_id + ", client_secret set: " + !!c.client_secret + ", KV binding: " + !!env.WITHINGS_KV);
      if (!env.WITHINGS_KV) return txt(lines.join("\n") + "\nSTOP: KV binding missing (add binding WITHINGS_KV, then Deploy)");
      let tokens;
      try {
        tokens = await getTokens(env);
        report(true, "tokens", "access_token present, expires_at " + tokens.expires_at);
      } catch (e) {
        return txt(lines.join("\n") + "\nFAIL tokens: " + (e.message || e));
      }
      const startSec = Math.floor(Date.now() / 1000) - 90 * 86400;
      const tests = [
        ["measure (weight+rhr)", () => fetchMeasures(tokens, startSec).then((r) => Object.keys(r.rhr).length + " rhr, " + Object.keys(r.weight).length + " weight days")],
        ["sleep", () => fetchSleep(tokens, startSec).then((r) => Object.keys(r).length + " days")],
        ["activity (steps)", () => fetchSteps(tokens, 7).then((r) => Object.keys(r).length + " days")],
        ["workouts", () => fetchWorkouts(tokens, 30).then((r) => r.length + " workouts")],
      ];
      for (const [name, fn] of tests) {
        try { report(true, name, await fn()); }
        catch (e) { report(false, name, String(e.message || e).slice(0, 300)); }
      }
      lines.push("=== end ===");
      return txt(lines.join("\n"));
    }

    if (url.pathname === "/backfill") {
      if (!(await tokenOk(url.searchParams.get("token") || "", c.sync_token))) {
        return jerr("Invalid or missing token", 401);
      }
      try {
        if (!env.WITHINGS_KV) return jerr("KV binding missing", 500);
        const tokens = await getTokens(env);
        const to = parseInt(url.searchParams.get("to") || "0") || Math.floor(Date.now() / 1000);
        const years = Math.min(3, Math.max(1, parseInt(url.searchParams.get("years") || "2")));
        const from = to - years * 365 * 86400;
        const partial = [];
        const measR = {}, measW = {}, slp = {}, stp = {}, wMap = {}, hrvMap = {};
        const workouts = [];
        const CHUNK = 180 * 86400;
        for (let cs = from; cs < to; cs += CHUNK) {
          const ce = Math.min(cs + CHUNK, to);
          try {
            const r = await fetchMeasures(tokens, cs, ce);
            Object.assign(measR, r.rhr); Object.assign(measW, r.weight);
          } catch (e) { partial.push("measures " + ymd(new Date(cs * 1000))); }
          try {
            const r = await fetchSleep(tokens, cs, ce);
            Object.entries(r).forEach(([d2, v]) => { if (!slp[d2] || v.min > slp[d2].min) slp[d2] = v; });
          } catch (e) { partial.push("sleep " + ymd(new Date(cs * 1000))); }
          try {
            const r = await fetchSteps(tokens, cs, ce);
            Object.entries(r).forEach(([d2, v]) => { if (!stp[d2] || (v.steps || 0) > (stp[d2].steps || 0)) stp[d2] = v; });
          } catch (e) { partial.push("steps " + ymd(new Date(cs * 1000))); }
          try {
            const r = await fetchWorkouts(tokens, cs, ce);
            r.forEach((w2) => { if (!wMap[w2.id]) { wMap[w2.id] = 1; workouts.push(w2); } });
          } catch (e) { partial.push("workouts " + ymd(new Date(cs * 1000))); }
          try {
            const r = await fetchHrv(tokens, cs, ce);
            r.forEach((h2) => { hrvMap[h2.date] = h2.rmssd; });
          } catch (e) { partial.push("hrv " + ymd(new Date(cs * 1000))); }
        }
        return jok({
          rhr: Object.entries(measR).map(([date, v]) => ({ date: date, bpm: v.v })),
          weight: Object.entries(measW).map(([date, v]) => ({ date: date, weight: v.v })),
          sleep: Object.entries(slp).map(([date, v]) => ({ date: date, sleep: v.min, hrMin: v.hrMin || 0, deep: v.deep || 0, light: v.light || 0, rem: v.rem || 0, wake: v.wake || 0, eff: v.eff || 0, bed: v.bed || 0, start: v.start || 0, end: v.end || 0 })),
          steps: Object.entries(stp).map(([date, s]) => ({ date: date, steps: s.steps || 0, meters: s.meters || 0, kcal: s.kcal || 0, totKcal: s.totKcal || 0, activeMin: s.activeMin || 0 })),
          workouts: workouts,
          hrv: Object.entries(hrvMap).map(([date, rmssd]) => ({ date: date, rmssd: rmssd })),
          partial: partial,
        });
      } catch (e) {
        return jerr(e.message || "Backfill failed", 500);
      }
    }

    // Plain-text sync report (counts only, no sensitive data)
    if (url.pathname === "/report") {
      if (!(await tokenOk(url.searchParams.get("token") || "", c.sync_token))) {
        return jerr("Invalid or missing token", 401);
      }
      try {
        if (!env.WITHINGS_KV) return txt("KV binding missing");
        const d = await buildPayload(env);
        await env.WITHINGS_KV.put(CACHE_KEY, JSON.stringify({ t: Math.floor(Date.now() / 1000), d: d }));
        const cacheNote = "cache refreshed by this report";
        return txt([
          "=== withings-sync v14 report ===",
          "rhr days: " + d.rhr.length,
          "weight days: " + d.weight.length,
          "sleep days: " + d.sleep.length,
          "step days: " + d.steps.length,
          "workouts: " + d.workouts.length,
          "hrv nights: " + d.hrv.length,
          "intraday hours: " + d.intraday.length,
          cacheNote,
          "partial: " + (d.partial && d.partial.length ? d.partial.join(" | ") : "none"),
        ].join("\n"));
      } catch (e) {
        return txt("REPORT ERROR: " + (e.message || e));
      }
    }

    if (url.pathname === "/api/measurements") {
      if (!(await tokenOk(url.searchParams.get("token") || "", c.sync_token))) {
        return jerr("Invalid or missing token", 401);
      }
      try {
        if (!env.WITHINGS_KV) return jerr("KV binding missing: add a binding named WITHINGS_KV, then Deploy", 500);
        const cached = await cachedPayload(env);
        if (cached) return jok(cached);
        const d = await buildPayload(env);
        await env.WITHINGS_KV.put(CACHE_KEY, JSON.stringify({ t: Math.floor(Date.now() / 1000), d: d }));
        return jok(d);
      } catch (e) {
        return jerr(e.message || "Sync failed", 500);
      }
    }

    return new Response("Withings sync service v14. See withings/README.md in the cardio-vo2-tracker repo.", { headers: CORS });
  },
};
