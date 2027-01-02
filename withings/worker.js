/**
 * Withings sync service for Cardio & VO2 (v16)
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
const VERSION = "v17";
const DAY = 86400;
const REQUEST_BUDGET = 36; // Leave headroom below Cloudflare's subrequest limit.
const REQUEST_PACE_MS = 350;
const TIMEZONE = "America/New_York";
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
function isoDay(sec) {
  const d = new Date(sec * 1000);
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
    const get = (type) => (parts.find((p) => p.type === type) || {}).value;
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch (e) { return d.toISOString().slice(0, 10); }
}
function ymd(d) { return isoDay(Math.floor(d.getTime() / 1000)); }
function hourInTimezone(sec) {
  try { return Number(new Intl.DateTimeFormat("en-US", { timeZone: TIMEZONE, hour: "2-digit", hourCycle: "h23" }).format(new Date(sec * 1000))); }
  catch (e) { return new Date(sec * 1000).getUTCHours(); }
}
function minuteInTimezone(sec) {
  try { return Number(new Intl.DateTimeFormat("en-US", { timeZone: TIMEZONE, minute: "2-digit" }).format(new Date(sec * 1000))); }
  catch (e) { return new Date(sec * 1000).getUTCMinutes(); }
}
function isLocalSyncTime(sec) {
  const hour = hourInTimezone(sec), minute = minuteInTimezone(sec);
  return minute === 0 && (hour === 9 || hour === 22);
}
function nightDay(sec) { const t = unix(sec); return t ? isoDay(t - (hourInTimezone(t) < 12 ? DAY : 0)) : ""; }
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
    const err = new Error(what + " returned non-JSON (HTTP " + r.status + "): " + raw.slice(0, 200));
    err.httpStatus = r.status;
    throw err;
  }
}

// Request state belongs to one tokens object / invocation, never to the whole isolate.
// This prevents concurrent dashboard requests from sharing a circuit breaker.
const REQUEST_STATES = new WeakMap();
function requestState(tokens, options) {
  if (!tokens || typeof tokens !== "object") throw new Error("Internal sync request state is missing");
  let s = REQUEST_STATES.get(tokens);
  if (!s) {
    s = { used: 0, budget: REQUEST_BUDGET, paceMs: REQUEST_PACE_MS, lastAt: 0, stopReason: "", waitSeconds: 0, retryAfter: 0 };
    REQUEST_STATES.set(tokens, s);
  }
  if (options) Object.assign(s, options);
  return s;
}
function requestStopped(tokens) {
  if (!tokens || typeof tokens !== "object") return false;
  const s = REQUEST_STATES.get(tokens);
  return !!(s && s.stopReason);
}
function requestStopError(what, s, reason, waitSeconds) {
  if (!s.stopReason) {
    s.stopReason = reason;
    s.waitSeconds = reason === "rate_limit" ? Math.max(1, Math.round(waitSeconds || 60)) : 0;
    s.retryAfter = reason === "rate_limit" ? Math.ceil(Date.now() / 1000) + s.waitSeconds : 0;
  }
  const remaining = Math.max(0, Math.ceil((s.retryAfter || 0) - Date.now() / 1000));
  const wait = remaining || s.waitSeconds;
  const message = reason === "rate_limit"
    ? "Withings rate limit reached" + (wait ? "; retry in about " + wait + "s" : "") + ". Remaining calls were skipped."
    : "Sync request budget reached; remaining calls were skipped to protect the Worker limit.";
  const e = new Error(what + ": " + message);
  e.code = reason === "rate_limit" ? "WITHINGS_RATE_LIMIT" : "REQUEST_BUDGET_REACHED";
  e.stop = true;
  e.waitSeconds = wait;
  e.retryAfter = s.retryAfter || 0;
  return e;
}
function isStopError(e) { return !!(e && e.stop); }
function conciseError(e) {
  const msg = String(e && e.message || e || "Unknown sync error").replace(/\s+/g, " ").trim();
  return msg.length > 220 ? msg.slice(0, 217) + "..." : msg;
}
async function apiPost(path, params, what, tokens, method) {
  const s = requestState(tokens);
  if (s.stopReason) throw requestStopError(what, s, s.stopReason, s.waitSeconds);
  if (s.used >= s.budget) throw requestStopError(what, s, "budget", 0);
  const elapsed = Date.now() - s.lastAt;
  if (s.lastAt && elapsed < s.paceMs) await new Promise((resolve) => setTimeout(resolve, s.paceMs - elapsed));
  if (s.stopReason) throw requestStopError(what, s, s.stopReason, s.waitSeconds);
  s.used++;
  s.lastAt = Date.now();
  const useGet = method === "GET";
  const r = useGet
    ? await fetch(API + path + "?" + String(params), { method: "GET" })
    : await fetch(API + path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: params });
  let d;
  try { d = await parseJson(r, what); }
  catch (e) {
    if (e.httpStatus === 429 || /too many requests/i.test(e.message)) {
      const wait = Number(r.headers.get("Retry-After")) || 60;
      throw requestStopError(what, s, "rate_limit", wait);
    }
    throw e;
  }
  if (!d || typeof d !== "object") throw new Error(what + " returned an invalid JSON payload");
  const body = d.body && typeof d.body === "object" ? d.body : {};
  const wait = Number(body.wait_seconds || d.wait_seconds || r.headers.get("Retry-After")) || 0;
  const limited = r.status === 429 || d.status === 601 || d.status === 429 || /too many requests/i.test(JSON.stringify(d));
  if (limited) throw requestStopError(what, s, "rate_limit", wait);
  if (d.status !== 0) throw new Error(what + " error " + d.status + ": " + JSON.stringify(body).slice(0, 160));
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

const CACHE_KEY = "cache:measurements:v17";
const CACHE_MAX_AGE = 11 * 3600; // seconds; four UTC triggers are filtered to two Eastern syncs


// ---------- normalization helpers (Withings mixes arrays, objects and epoch/date strings) ----------
function num(v, fallback = 0) { const x = Number(v); return Number.isFinite(x) ? x : fallback; }
function metricNum(v) { if (v === undefined || v === null || v === "") return null; const x = Number(v); return Number.isFinite(x) ? x : null; }
function metricRound(v) { const x = metricNum(v); return x === null ? null : Math.round(x); }
function unix(v) { if (typeof v === "string" && v.trim() && !Number.isFinite(Number(v))) { const parsed = Date.parse(v); if (Number.isFinite(parsed)) return Math.floor(parsed / 1000); } let x = num(v); if (x > 1e12) x = Math.floor(x / 1000); return x; }
function dayString(v) {
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const t = unix(v);
  return t ? isoDay(t) : "";
}
function rows(series) {
  if (!series) return [];
  if (Array.isArray(series)) return series.flatMap((value) => Array.isArray(value) ? rows(value) : [{ key: "", value }]);
  if (typeof series === "object") return Object.entries(series).flatMap(([key, value]) => Array.isArray(value) ? value.map((v) => ({ key, value: v })) : [{ key, value }]);
  return [];
}
function pick(s, d, names, fallback = 0) {
  for (const k of names) {
    if (s && s[k] !== undefined && s[k] !== null && s[k] !== "") return s[k];
    if (d && d[k] !== undefined && d[k] !== null && d[k] !== "") return d[k];
  }
  return fallback;
}
function extractSamples(s, d, names, fallbackTs) {
  const raw = pick(s, d, names, null);
  if (raw === null || raw === undefined) return [];
  const base = unix(pick(s, d, ["startdate", "start", "date"], 0)) || unix(fallbackTs);
  const one = (v, ts) => {
    if (Array.isArray(v)) return v.flatMap((x, i) => one(x, ts + i * 60));
    if (v && typeof v === "object") {
      const ownTs = unix(pick(v, {}, ["startdate", "timestamp", "date", "ts", "time"], 0)) || ts;
      const vv = pick(v, {}, ["value", "avg", "hr", "heart_rate"], null);
      if (vv !== null && typeof vv !== "object") { const x = Number(vv); return Number.isFinite(x) ? [{ h: ownTs, value: x }] : []; }
      // Some endpoints return {epoch: value} or {epoch: {value}} nested maps.
      return Object.entries(v).filter(([k]) => !/^(startdate|enddate|start|end|date|ts|timestamp|time|state|duration|category|id|deviceid|model|model_id)$/.test(k)).flatMap(([k, x]) => one(x, unix(k) || ownTs));
    }
    const x = Number(v);
    return Number.isFinite(x) ? [{ h: ts, value: x }] : [];
  };
  if (typeof raw === "object" && !Array.isArray(raw) && raw.value !== undefined) return one(raw, base);
  if (Array.isArray(raw)) return raw.flatMap((v, i) => one(v, unix(pick(v, {}, ["startdate", "timestamp", "date", "ts", "time"], 0)) || base + i * 60));
  if (typeof raw === "object") return Object.entries(raw).flatMap(([k, v]) => one(v, unix(pick(v, {}, ["startdate", "timestamp", "date", "ts", "time"], 0)) || unix(k) || base));
  return one(raw, base);
}
function addHour(hours, ts, value) {
  const t = unix(ts), v = num(value);
  if (!t || !Number.isFinite(v)) return;
  const h = Math.floor(t / 3600) * 3600;
  if (!hours[h]) hours[h] = { h, n: 0, sum: 0, min: 999, max: 0 };
  const o = hours[h]; o.n++; o.sum += v; o.min = Math.min(o.min, v); o.max = Math.max(o.max, v);
}
function finalizeHours(hours) {
  return Object.values(hours).map((o) => ({ h: o.h, avg: Math.round(o.sum / o.n), min: Math.round(o.min), max: Math.round(o.max), n: o.n })).sort((a, b) => a.h - b.h);
}
function uniqueSamples(list, source) {
  const map = new Map();
  (list || []).forEach((v) => { const h = unix(v.h), value = Number(v.value); if (!h || !Number.isFinite(value)) return; const s = v.source || source; map.set(`${h}:${s}:${value}`, { h, value, source: s }); });
  return [...map.values()].sort((a, b) => a.h - b.h).slice(-1200);
}
function normalizeSleep(day, v) {
  return {
    date: day,
    sleep: Math.round(num(v.sleep !== undefined ? v.sleep : v.min)),
    hrMin: Math.round(num(v.hrMin)), hrAvg: Math.round(num(v.hrAvg)), hrMax: Math.round(num(v.hrMax)),
    deep: Math.round(num(v.deep)), light: Math.round(num(v.light)), rem: Math.round(num(v.rem)), wake: Math.round(num(v.wake)),
    eff: Math.round(num(v.eff)), bed: Math.round(num(v.bed)),
    latency: Math.round(num(v.latency)), waso: Math.round(num(v.waso)),
    rmssd: Math.round(num(v.rmssd) * 10) / 10,
    start: unix(v.start), end: unix(v.end),
  };
}
function mergeSleep(a, b) {
  const out = { ...a, ...b };
  for (const k of ["sleep", "deep", "light", "rem", "wake", "hrMin", "hrAvg", "hrMax", "eff", "bed", "latency", "waso", "rmssd"]) {
    if (!num(out[k]) && num(a[k])) out[k] = a[k];
  }
  out.start = unix(b.start) || unix(a.start); out.end = unix(b.end) || unix(a.end);
  return out;
}
function assemblePayload(parts) {
  const meas = parts.meas || { rhr: {}, weight: {}, metrics: [] };
  const sleep = {};
  const raw = parts.rawSleep || {};
  (raw.nights || []).forEach((v) => { const r = normalizeSleep(v.date, v); sleep[r.date] = mergeSleep(sleep[r.date] || {}, r); });
  const sleepRows = Array.isArray(parts.sleep) ? parts.sleep.map((v) => ({ key: v.date, value: v })) : Object.entries(parts.sleep || {}).map(([key, value]) => ({ key, value }));
  sleepRows.forEach(({ key, value }) => { const day = dayString(value.date || key); if (!day) return; const r = normalizeSleep(day, value); sleep[day] = mergeSleep(sleep[day] || {}, r); });

  const hrv = {};
  const addHrv = (day, value) => { const d = dayString(day), v = num(value); if (d && v > 5) hrv[d] = v; };
  (raw.hrv || []).forEach((v) => addHrv(v.date, v.rmssd));
  (parts.hrv || []).forEach((v) => addHrv(v.date, v.rmssd));
  Object.values(sleep).forEach((v) => { if (v.rmssd > 5) addHrv(v.date, v.rmssd); });

  const stepRows = Array.isArray(parts.steps) ? parts.steps.map((v) => ({ key: v.date, value: v })) : Object.entries(parts.steps || {}).map(([key, value]) => ({ key, value }));
  const steps = stepRows.map(({ key, value: s }) => {
    const activeSec = metricNum(s.activeSec !== undefined ? s.activeSec : s.active);
    const activeMin = activeSec !== null ? Math.round(activeSec / 60) : metricRound(s.activeMin);
    const minutes = (direct, raw) => {
      if (direct !== undefined) return metricRound(direct);
      const value = metricNum(raw); return value === null ? null : Math.round(value / 60);
    };
    return {
      date: dayString(s.date || key), steps: metricRound(s.steps), meters: metricRound(s.meters !== undefined ? s.meters : s.distance),
      kcal: metricRound(s.kcal !== undefined ? s.kcal : s.calories), totKcal: metricRound(s.totKcal !== undefined ? s.totKcal : s.totalcalories),
      activeSec: metricRound(activeSec), activeMin,
      softMin: minutes(s.softMin, s.soft), moderateMin: minutes(s.moderateMin, s.moderate), intenseMin: minutes(s.intenseMin, s.intense),
      elevation: metricRound(s.elevation), hrAvg: metricRound(s.hrAvg !== undefined ? s.hrAvg : s.hr_average),
      hrMin: metricRound(s.hrMin !== undefined ? s.hrMin : s.hr_min), hrMax: metricRound(s.hrMax !== undefined ? s.hrMax : s.hr_max),
      hrZones: s.hrZones || null,
    };
  }).filter((v) => v.date).sort((a, b) => a.date.localeCompare(b.date));

  const workoutMap = {};
  (parts.workouts || []).forEach((w) => { const id = String(w.id || `${w.start || w.date}:${w.category}:${w.duration}`); workoutMap[id] = { ...w, id }; });
  const intra = parts.intraday && !Array.isArray(parts.intraday) ? parts.intraday : { hours: parts.intraday || [], samples: [], metrics: {} };
  const hourMap = {}, sleepHourMap = {};
  const mergeHours = (target, list) => (list || []).forEach((o) => {
    const h = unix(o.h); if (!h) return;
    const count = Math.max(1, num(o.n, 1)), avg = num(o.avg), mn = num(o.min, avg), mx = num(o.max, avg);
    if (!target[h]) target[h] = { h, n: 0, sum: 0, min: 999, max: 0 };
    const x = target[h]; x.n += count; x.sum += avg * count; x.min = Math.min(x.min, mn); x.max = Math.max(x.max, mx);
  });
  mergeHours(hourMap, intra.hours); mergeHours(sleepHourMap, raw.hours);
  const samples = uniqueSamples(intra.samples || [], "intraday");
  const sleepSamples = uniqueSamples(raw.samples || [], "sleep");
  // Prefer buckets rebuilt from deduplicated samples when both forms are present.
  // This keeps repeated API responses from inflating n/averages, while retaining
  // older aggregate-only buckets that have no raw samples in the payload.
  const replaceWithSampleBuckets = (target, list) => {
    const rebuilt = {};
    list.forEach((x) => addHour(rebuilt, x.h, x.value));
    Object.entries(rebuilt).forEach(([h, value]) => { target[h] = value; });
  };
  replaceWithSampleBuckets(hourMap, samples);
  replaceWithSampleBuckets(sleepHourMap, sleepSamples);
  const partial = [];
  const addPartial = (value) => {
    let msg = conciseError(value);
    if (/rate limit|too many requests|error 601/i.test(msg)) {
      const matched = msg.match(/about\s+(\d+)s/i);
      const wait = num(parts.waitSeconds, 0) || Number(matched && matched[1]) || 0;
      msg = "Withings rate limit reached" + (wait ? "; retry in about " + wait + "s" : "") + ". Imported data was kept.";
    } else if (/request budget reached/i.test(msg)) {
      msg = "Sync request budget reached; remaining sources were skipped. Imported data was kept.";
    }
    if (msg && !partial.includes(msg)) partial.push(msg);
  };
  (parts.partial || []).forEach(addPartial);
  (raw.errors || []).forEach((e) => addPartial("rawSleep: " + conciseError(e)));
  (intra.errors || []).forEach((e) => addPartial("intraday: " + conciseError(e)));
  const cleanMetrics = (source) => Object.fromEntries(Object.entries(source || {}).map(([k, vals]) => [k, uniqueSamples(vals, k).map((v) => ({ h: v.h, value: v.value }))]).filter(([, vals]) => vals.length));
  const intradayMetrics = cleanMetrics(intra.metrics), sleepMetrics = cleanMetrics(raw.metrics);
  return {
    version: VERSION,
    generatedAt: Math.floor(Date.now() / 1000),
    rhr: Object.entries(meas.rhr || {}).map(([date, v]) => ({ date, bpm: v.v })).sort((a, b) => a.date.localeCompare(b.date)),
    weight: Object.entries(meas.weight || {}).map(([date, v]) => ({ date, weight: v.v })).sort((a, b) => a.date.localeCompare(b.date)),
    measures: meas.metrics || parts.measures || [],
    devices: parts.devices || [],
    user: parts.user || null,
    sleep: Object.values(sleep).filter((v) => v.date).sort((a, b) => a.date.localeCompare(b.date)),
    steps,
    workouts: Object.values(workoutMap).sort((a, b) => num(a.start || a.date) - num(b.start || b.date)),
    hrv: Object.entries(hrv).map(([date, rmssd]) => ({ date, rmssd })).sort((a, b) => a.date.localeCompare(b.date)),
    intraday: finalizeHours(hourMap),
    sleepIntraday: finalizeHours(sleepHourMap),
    intradaySamples: samples,
    sleepSamples,
    intradayMetrics,
    sleepMetrics,
    partial: partial.slice(0, 12),
    stopReason: parts.stopReason || "",
    retryAfter: num(parts.retryAfter, 0) || null,
    waitSeconds: num(parts.waitSeconds, 0),
    requestCount: num(parts.requestCount, 0),
  };
}

function applyRequestStop(parts, tokens) {
  const s = requestState(tokens);
  if (!s.stopReason) return false;
  parts.stopReason = s.stopReason;
  parts.retryAfter = s.retryAfter || 0;
  parts.waitSeconds = s.waitSeconds || 0;
  parts.partial.push(s.stopReason === "rate_limit"
    ? "Withings rate limit reached; retry in about " + (s.waitSeconds || 60) + "s. Imported data was kept."
    : "Sync request budget reached; remaining sources were skipped. Imported data was kept.");
  return true;
}

async function buildPayload(env) {
  const now = Math.floor(Date.now() / 1000);
  const startSec = now - 90 * DAY;
  const tokens = await getTokens(env);
  requestState(tokens, { budget: REQUEST_BUDGET, paceMs: REQUEST_PACE_MS });
  const parts = { partial: [] };
  const tasks = [
    ["meas", () => fetchMeasures(tokens, startSec, now)],
    ["sleep", () => fetchSleep(tokens, startSec, now)],
    ["steps", () => fetchSteps(tokens, startSec, now, true)],
    ["workouts", () => fetchWorkouts(tokens, startSec, now, true)],
    // Raw series are a recent-window bonus. Daily summaries carry full history.
    ["rawSleep", () => fetchSleepRaw(tokens, now - DAY, now)],
    ["intraday", () => fetchIntraday(tokens, 2)],
    ["devices", () => fetchDevices(tokens)],
    ["user", () => fetchUser(tokens)],
  ];
  // Sequential calls make the pacing and rate-limit circuit breaker effective.
  for (const [name, fn] of tasks) {
    try { parts[name] = await fn(); }
    catch (e) { parts.partial.push(name + ": " + conciseError(e)); }
    if (applyRequestStop(parts, tokens)) break;
  }
  parts.requestCount = requestState(tokens).used;
  return assemblePayload(parts);
}

async function cachedPayload(env) {
  const raw = await env.WITHINGS_KV.get(CACHE_KEY);
  if (raw) {
    try {
      const c = JSON.parse(raw);
      // A partial optional source must not trigger a rebuild storm on every open.
      // Its warning remains visible in the payload and in the app.
      if (c.t > Date.now() / 1000 - CACHE_MAX_AGE && c.d && c.d.version === VERSION) return c.d;
    } catch (e) {}
  }
  return null;
}

// Body measurements: request every available type, then keep the raw metrics as well as weight/RHR.
async function fetchMeasures(tokens, startSec, endSec) {
  const d = await apiPost("/measure", new URLSearchParams({
    action: "getmeas", access_token: tokens.access_token,
    startdate: String(startSec), enddate: String(endSec || Math.floor(Date.now() / 1000)),
  }), "Measure API", tokens);
  const weight = {}, rhr = {}, metrics = [];
  rows(d.body && d.body.measuregrps).forEach(({ value: g }) => {
    rows(g && g.measures).forEach(({ value: m }) => {
      if (!m || typeof m !== "object") return;
      const val = num(m.value) * Math.pow(10, num(m.unit));
      const ts = unix(g.date), day = dayString(g.date) || (ts ? isoDay(ts) : ""), type = num(m.type);
      if (!day) return;
      metrics.push({ date: day, ts, type, value: Math.round(val * 100) / 100, unit: num(m.unit) });
      if (type === 1 && val > 20 && val < 400) {
        if (!weight[day] || ts >= weight[day].t) weight[day] = { t: ts, v: Math.round(val * 10) / 10 };
      }
      if (type === 11 && val > 30 && val < 130) {
        if (!rhr[day] || ts >= rhr[day].t) rhr[day] = { t: ts, v: Math.round(val) };
      }
    });
  });
  return { weight, rhr, metrics };
}

async function sleepSummaryRequest(tokens, startSec, endSec, fields) {
  return apiPost("/v2/sleep", new URLSearchParams({
    action: "getsummary", access_token: tokens.access_token, data_fields: fields,
    startdateymd: ymd(new Date((startSec - DAY) * 1000)),
    enddateymd: ymd(new Date((endSec || Math.floor(Date.now() / 1000)) * 1000)),
  }), "Sleep API", tokens);
}
async function fetchSleep(tokens, startSec, endSec) {
  const core = "asleepduration,sleepingduration,hr_min,deepsleepduration,lightsleepduration,remsleepduration,wakeupduration,sleep_efficiency,total_timeinbed";
  const full = core + ",hr_average,hr_max,sleep_latency,durationtosleep,durationtowakeup,waso,out_of_bed_count,rmssd_start_avg,rmssd_end_avg,snoring,snoringepisodecount,apnea_hypopnea_index,breathing_disturbances_intensity,nb_rem_episodes";
  let d;
  try { d = await sleepSummaryRequest(tokens, startSec, endSec, full); }
  catch (e) {
    if (isStopError(e) || requestStopped(tokens)) throw e;
    d = await sleepSummaryRequest(tokens, startSec, endSec, core);
  }
  const sleep = {};
  rows(d.body && d.body.series).forEach(({ key, value: s }) => {
    const data = s.data || {};
    const start = unix(pick(s, data, ["startdate", "start"], 0)) || unix(key);
    const end = unix(pick(s, data, ["enddate", "end"], 0));
    const duration = num(pick(s, data, ["asleepduration", "sleepingduration"], 0)) || Math.max(0, end - start);
    if (duration <= 600) return;
    const day = dayString(s.date || key || start); if (!day) return;
    const rmssdStart = num(pick(s, data, ["rmssd_start_avg"], 0)), rmssdEnd = num(pick(s, data, ["rmssd_end_avg"], 0));
    const rec = {
      date: day, min: Math.round(duration / 60), start, end,
      hrMin: Math.round(num(pick(s, data, ["hr_min"], 0))),
      hrAvg: Math.round(num(pick(s, data, ["hr_average", "hr_avg"], 0))),
      hrMax: Math.round(num(pick(s, data, ["hr_max"], 0))),
      deep: Math.round(num(pick(s, data, ["deepsleepduration"], 0)) / 60),
      light: Math.round(num(pick(s, data, ["lightsleepduration"], 0)) / 60),
      rem: Math.round(num(pick(s, data, ["remsleepduration"], 0)) / 60),
      wake: Math.round(num(pick(s, data, ["wakeupduration"], 0)) / 60),
      eff: Math.round(num(pick(s, data, ["sleep_efficiency"], 0))),
      bed: Math.round(num(pick(s, data, ["total_timeinbed"], 0)) / 60),
      latency: Math.round(num(pick(s, data, ["sleep_latency", "durationtosleep"], 0)) / 60),
      waso: Math.round(num(pick(s, data, ["waso"], 0)) / 60),
      rmssd: (rmssdStart || rmssdEnd) ? Math.round(((rmssdStart + rmssdEnd) / ((rmssdStart && rmssdEnd) ? 2 : 1)) * 10) / 10 : 0,
    };
    if (!sleep[day] || rec.min > sleep[day].min) sleep[day] = rec;
  });
  return sleep;
}

// Daily activity. `active`, `soft`, `moderate`, and `intense` are seconds, not minutes.
async function fetchSteps(tokens, startSec, endSec, extras = true) {
  const core = "steps,distance,calories,totalcalories,active";
  const full = core + ",elevation,soft,moderate,intense,hr_average,hr_min,hr_max,hr_zone_0,hr_zone_1,hr_zone_2,hr_zone_3";
  const params = (fields) => new URLSearchParams({
    action: "getactivity", access_token: tokens.access_token,
    startdateymd: ymd(new Date(startSec * 1000)), enddateymd: ymd(new Date((endSec || Math.floor(Date.now() / 1000)) * 1000)),
    data_fields: fields,
  });
  let d;
  try { d = await apiPost("/v2/measure", params(extras ? full : core), "Activity API", tokens); }
  catch (e) {
    if (!extras || isStopError(e) || requestStopped(tokens)) throw e;
    d = await apiPost("/v2/measure", params(core), "Activity core fallback API", tokens);
  }
  const steps = {};
  rows(d.body && d.body.activities).forEach(({ key, value: a }) => {
    const day = dayString(a.date || key); if (!day) return;
    const active = metricNum(a.active);
    const zones = [a.hr_zone_0, a.hr_zone_1, a.hr_zone_2, a.hr_zone_3].map(metricNum);
    steps[day] = {
      steps: metricRound(a.steps), meters: metricRound(a.distance), kcal: metricRound(a.calories), totKcal: metricRound(a.totalcalories),
      activeSec: metricRound(active), activeMin: active === null ? null : Math.round(active / 60),
      softMin: metricNum(a.soft) === null ? null : Math.round(metricNum(a.soft) / 60), moderateMin: metricNum(a.moderate) === null ? null : Math.round(metricNum(a.moderate) / 60), intenseMin: metricNum(a.intense) === null ? null : Math.round(metricNum(a.intense) / 60),
      elevation: metricRound(a.elevation), hrAvg: metricRound(a.hr_average), hrMin: metricRound(a.hr_min), hrMax: metricRound(a.hr_max),
      hrZones: zones.some((v) => v !== null) ? zones : null,
    };
  });
  return steps;
}

// Raw sleep is optional and device/plan dependent. Fetch only the latest 24 hours;
// older raw samples already imported in the app are preserved by its sparse merge.
async function fetchSleepRaw(tokens, startSec, endSec) {
  const nights = {}, hrvMap = {}, hours = {}, samples = [], metrics = {}, errors = [], seen = new Set(), seenHr = new Set();
  const end = endSec || Math.floor(Date.now() / 1000);
  const latestStart = Math.max(startSec, end - DAY);
  let calls = 0;
  for (let cs = latestStart; cs < end && calls < 1; cs += DAY) {
    const from = cs, to = Math.min(cs + DAY, end);
    if (to <= from) continue;
    calls++;
    try {
      const d = await apiPost("/v2/sleep", new URLSearchParams({
        action: "get", access_token: tokens.access_token, data_fields: "hr,rr,snoring,sdnn_1,rmssd,mvt_score",
        startdate: String(from), enddate: String(to),
      }), "Sleep series API", tokens);
      rows(d.body && d.body.series).forEach(({ key, value: s }) => {
        const data = s.data || {};
        const start = unix(pick(s, data, ["startdate", "start"], 0)) || unix(key);
        const finish = unix(pick(s, data, ["enddate", "end"], 0)) || start + num(pick(s, data, ["duration"], 0));
        if (!start) return;
        const state = num(pick(s, data, ["state"], -1));
        const day = nightDay(start); if (!day) return;
        const sig = `${start}:${finish}:${state}`; if (seen.has(sig)) return; seen.add(sig);
        const rec = nights[day] || (nights[day] = { date: day, start, end: finish, sleepSec: 0, deepSec: 0, lightSec: 0, remSec: 0, wakeSec: 0, hrValues: [] });
        rec.start = Math.min(rec.start || start, start); rec.end = Math.max(rec.end || finish, finish);
        const duration = Math.max(0, finish - start);
        if (state === 0) rec.wakeSec += duration;
        else if (state === 1) { rec.lightSec += duration; rec.sleepSec += duration; }
        else if (state === 2) { rec.deepSec += duration; rec.sleepSec += duration; }
        else if (state === 3) { rec.remSec += duration; rec.sleepSec += duration; }
        extractSamples(s, data, ["hr", "heart_rate"], start).forEach((x) => {
          if (x.value < 30 || x.value > 220 || !x.h) return;
          const h = unix(x.h), hrKey = `${h}:${x.value}`;
          if (seenHr.has(hrKey)) return; seenHr.add(hrKey);
          rec.hrValues.push(x.value); addHour(hours, h, x.value); samples.push({ h, value: x.value, source: "sleep" });
        });
        extractSamples(s, data, ["rmssd"], start).forEach((x) => {
          if (x.value <= 5 || x.value > 300) return;
          if (!hrvMap[day]) hrvMap[day] = [];
          hrvMap[day].push(x.value);
          if (!metrics.rmssd) metrics.rmssd = [];
          metrics.rmssd.push({ h: x.h, value: x.value });
        });
        [["rr", ["rr"]], ["snoring", ["snoring"]], ["sdnn_1", ["sdnn_1"]], ["mvt_score", ["mvt_score"]]].forEach(([name, fields]) => {
          extractSamples(s, data, fields, start).forEach((x) => {
            if (!x.h || !Number.isFinite(x.value)) return;
            if (!metrics[name]) metrics[name] = [];
            metrics[name].push({ h: x.h, value: x.value });
          });
        });
      });
    } catch (e) {
      errors.push(conciseError(e));
      if (isStopError(e) || requestStopped(tokens)) break;
    }
  }
  const nightOut = Object.values(nights).map((r) => ({
    date: r.date, sleep: Math.round(r.sleepSec / 60), start: r.start, end: r.end,
    deep: Math.round(r.deepSec / 60), light: Math.round(r.lightSec / 60), rem: Math.round(r.remSec / 60), wake: Math.round(r.wakeSec / 60),
    hrMin: r.hrValues.length ? Math.round(Math.min(...r.hrValues)) : 0,
    hrAvg: r.hrValues.length ? Math.round(r.hrValues.reduce((a, b) => a + b, 0) / r.hrValues.length) : 0,
    hrMax: r.hrValues.length ? Math.round(Math.max(...r.hrValues)) : 0,
  })).filter((r) => r.sleep > 10 || r.wake > 10 || r.hrAvg);
  const hrv = Object.entries(hrvMap).map(([date, vals]) => ({ date, rmssd: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 }));
  Object.keys(metrics).forEach((k) => { metrics[k] = metrics[k].slice(-800); });
  return { nights: nightOut, hrv, hours: finalizeHours(hours), samples: samples.slice(-800), metrics, errors };
}
async function fetchHrv(tokens, startSec, endSec) {
  const end = endSec || Math.floor(Date.now() / 1000);
  return (await fetchSleepRaw(tokens, Math.max(startSec, end - 5 * DAY), end)).hrv;
}

// Intraday activity is limited to 24 hours per request and series is commonly an object keyed by epoch.
async function fetchIntraday(tokens, days) {
  const hours = {}, samples = [], metrics = {}, errors = [], seenHr = new Set();
  const end = Math.floor(Date.now() / 1000), start = end - days * DAY;
  const process = (d) => {
    rows(d.body && d.body.series).forEach(({ key, value: s }) => {
      const data = s.data && typeof s.data === "object" ? s.data : {};
      const base = unix(pick(s, data, ["startdate", "start", "date"], 0)) || unix(key);
      const definitions = [
        ["heart_rate", ["heart_rate", "hr"]], ["spo2_auto", ["spo2_auto"]], ["rmssd", ["rmssd"]],
        ["sdnn1", ["sdnn1", "sdnn_1"]], ["hrv_quality", ["hrv_quality"]], ["rr", ["rr"]],
        ["core_body_temperature", ["core_body_temperature"]], ["chest_movement_rate", ["chest_movement_rate"]],
        ["steps", ["steps"]], ["distance", ["distance"]], ["calories", ["calories"]], ["duration", ["duration"]],
        ["elevation", ["elevation"]], ["stroke", ["stroke"]], ["pool_lap", ["pool_lap"]],
      ];
      definitions.forEach(([name, fields]) => {
        extractSamples(s, data, fields, base).forEach((x) => {
          if (!x.h || !Number.isFinite(x.value)) return;
          if (name === "heart_rate") {
            if (x.value < 30 || x.value > 220) return;
            const h = unix(x.h), hrKey = `${h}:${x.value}`;
            if (seenHr.has(hrKey)) return; seenHr.add(hrKey);
            addHour(hours, h, x.value); samples.push({ h, value: x.value, source: "intraday" });
          } else {
            if (!metrics[name]) metrics[name] = [];
            metrics[name].push({ h: x.h, value: x.value });
          }
        });
      });
    });
  };
  for (let cs = start; cs < end; cs += DAY) {
    const ce = Math.min(cs + DAY, end);
    const params = (fields) => new URLSearchParams({ action: "getintradayactivity", access_token: tokens.access_token, startdate: String(cs), enddate: String(ce), data_fields: fields });
    const call = async (fields, label) => {
      try { process(await apiPost("/v2/measure", params(fields), label, tokens)); return true; }
      catch (e) { errors.push(label + ": " + conciseError(e)); return false; }
    };
    const coreOk = await call("heart_rate,steps,distance,calories,duration", "Intraday core API");
    if (requestStopped(tokens)) break;
    if (!coreOk) {
      await call("heart_rate", "Intraday HR fallback API");
      if (requestStopped(tokens)) break;
      await call("steps,distance,calories,duration", "Intraday activity fallback API");
      if (requestStopped(tokens)) break;
    }
    // One optional combined request instead of four parallel field-group calls.
    // Core data is already safe if a device rejects this optional group.
    await call("elevation,stroke,pool_lap,spo2_auto,rmssd,sdnn1,hrv_quality,core_body_temperature,rr,chest_movement_rate", "Intraday optional API");
    if (requestStopped(tokens)) break;
  }
  Object.keys(metrics).forEach((k) => { metrics[k] = uniqueSamples(metrics[k], k).slice(-500).map((v) => ({ h: v.h, value: v.value })); });
  return { hours: finalizeHours(hours), samples: uniqueSamples(samples, "intraday").slice(-800), metrics, errors };
}

// Workouts keep top-level id/startdate/enddate/duration and also accept data.effduration.
async function fetchWorkouts(tokens, startSec, endSec, extras = true) {
  const out = [];
  const core = "calories,hr_average,hr_min,hr_max,steps,distance";
  const full = core + ",effduration,elevation,intensity,hr_zone_0,hr_zone_1,hr_zone_2,hr_zone_3,spo2_average";
  let offset = 0, more = true, guard = 0;
  while (more && guard++ < 20) {
    const params = (fields) => new URLSearchParams({
      action: "getworkouts", access_token: tokens.access_token,
      startdateymd: ymd(new Date(startSec * 1000)), enddateymd: ymd(new Date((endSec || Math.floor(Date.now() / 1000)) * 1000)),
      data_fields: fields, offset: String(offset),
    });
    let d;
    try { d = await apiPost("/v2/measure", params(extras ? full : core), "Workouts API", tokens); }
    catch (e) {
      if (!extras || isStopError(e) || requestStopped(tokens)) throw e;
      d = await apiPost("/v2/measure", params(core), "Workouts core fallback API", tokens);
    }
    const b = d.body || {};
    const series = rows(b.series);
    series.forEach(({ key, value: s }) => {
      const data = s.data || {};
      const start = unix(pick(s, data, ["startdate", "start"], 0)) || unix(s.date) || unix(key);
      const end = unix(pick(s, data, ["enddate", "end"], 0));
      const duration = num(pick(s, data, ["duration", "effduration"], 0)) || Math.max(0, end - start);
      const day = dayString(s.date || start);
      const id = String(pick(s, data, ["id"], "") || `${start || day}:${num(s.category)}:${Math.round(duration)}:${num(pick(s, data, ["calories"], 0))}`);
      out.push({
        id, category: num(s.category), date: start || (day ? Math.floor(Date.parse(day + "T12:00:00Z") / 1000) : 0), day,
        start, end, duration: Math.round(duration),
        calories: Math.round(num(pick(s, data, ["calories"], 0))),
        hr: Math.round(num(pick(s, data, ["hr_average", "hr_avg"], 0))),
        hrMin: Math.round(num(pick(s, data, ["hr_min"], 0))), hrMax: Math.round(num(pick(s, data, ["hr_max"], 0))),
        steps: Math.round(num(pick(s, data, ["steps"], 0))), distance: Math.round(num(pick(s, data, ["distance", "manual_distance"], 0))),
        elevation: Math.round(num(pick(s, data, ["elevation"], 0))), intensity: Math.round(num(pick(s, data, ["intensity"], 0))),
        spo2: Math.round(num(pick(s, data, ["spo2_average"], 0))),
        hrZones: [num(pick(s, data, ["hr_zone_0"], 0)), num(pick(s, data, ["hr_zone_1"], 0)), num(pick(s, data, ["hr_zone_2"], 0)), num(pick(s, data, ["hr_zone_3"], 0))],
      });
    });
    more = b.more === true || b.more === 1;
    const nextOffset = num(b.offset, 0);
    offset = nextOffset || offset + series.length;
    if (!series.length) more = false;
  }
  return out;
}

// Account profile: equation sex and birthdate for the app's fitness-age estimate.
async function fetchUser(tokens) {
  const d = await apiPost("/user", new URLSearchParams({
    action: "getbyuserid", access_token: tokens.access_token,
  }), "User API", tokens, "GET");
  const body = d.body && typeof d.body === "object" ? d.body : {};
  const list = rows(body.users);
  const v = list.length && list[0].value && typeof list[0].value === "object" ? list[0].value : null;
  if (!v) return { sex: null, birthdate: null };
  const gender = num(v.gender);
  const sex = gender === 0 ? "men" : gender === 1 ? "women" : null;
  let birthdate = null;
  const bd = v.birthdate;
  if (typeof bd === "string" && /^\d{4}-\d{2}-\d{2}/.test(bd)) birthdate = bd.slice(0, 10);
  else { const t = unix(bd); if (t) birthdate = ymd(new Date(t * 1000)); }
  return { sex, birthdate };
}

async function fetchDevices(tokens) {
  try {
    const d = await apiPost("/v2/user", new URLSearchParams({ action: "getdevice", access_token: tokens.access_token }), "Devices API", tokens);
    return rows(d.body && d.body.devices).map(({ value: x }) => ({ model: x.model || x.name || "Withings device", model_id: x.model_id || x.model || "", type: x.type || x.category || "", brand: x.brand || "Withings" }));
  } catch (e) { return []; }
}

export default {
  async scheduled(event, env, ctx) {
    // The wrangler config keeps four UTC triggers for DST coverage. Only the
    // triggers that land at 09:00 or 22:00 in America/New_York may build data.
    const scheduledSec = Math.floor((event && event.scheduledTime || Date.now()) / 1000);
    if (!isLocalSyncTime(scheduledSec)) return;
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
      const lines = ["=== withings-sync " + VERSION + " debug ==="];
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
        ["activity (steps)", () => fetchSteps(tokens, Math.floor(Date.now() / 1000) - 7 * DAY).then((r) => Object.keys(r).length + " days")],
        ["workouts", () => fetchWorkouts(tokens, Math.floor(Date.now() / 1000) - 30 * DAY).then((r) => r.length + " workouts")],
      ];
      requestState(tokens, { budget: REQUEST_BUDGET, paceMs: REQUEST_PACE_MS });
      for (const [name, fn] of tests) {
        if (requestStopped(tokens)) { report(false, "remaining tests", "skipped after sync stop"); break; }
        try { report(true, name, await fn()); }
        catch (e) { report(false, name, conciseError(e)); }
      }
      lines.push("=== end ===");
      return txt(lines.join("\n"));
    }

    if (url.pathname === "/backfill") {
      if (!(await tokenOk(url.searchParams.get("token") || "", c.sync_token))) return jerr("Invalid or missing token", 401);
      try {
        if (!env.WITHINGS_KV) return jerr("KV binding missing", 500);
        const tokens = await getTokens(env);
        requestState(tokens, { budget: REQUEST_BUDGET, paceMs: 450 });
        const to = parseInt(url.searchParams.get("to") || "0") || Math.floor(Date.now() / 1000);
        const years = Math.min(3, Math.max(1, parseInt(url.searchParams.get("years") || "2")));
        const from = to - years * 365 * DAY;
        const parts = { meas: { rhr: {}, weight: {}, metrics: [] }, sleep: {}, steps: {}, workouts: [], hrv: [], rawSleep: { nights: [], hrv: [], hours: [], samples: [], metrics: {}, errors: [] }, partial: [] };
        const CHUNK = 180 * DAY;
        const attempt = async (name, cs, fn) => {
          try { await fn(); }
          catch (e) { parts.partial.push(name + " " + ymd(new Date(cs * 1000)) + ": " + conciseError(e)); }
          return !applyRequestStop(parts, tokens);
        };
        // Best effort: the account profile is one extra call and must not block history.
        await attempt("user", from, async () => { parts.user = await fetchUser(tokens); });
        for (let cs = from; cs < to; cs += CHUNK) {
          const ce = Math.min(cs + CHUNK, to);
          // Daily summaries only: no raw-sleep or intraday fan-out in history.
          if (!await attempt("measures", cs, async () => { const r = await fetchMeasures(tokens, cs, ce); Object.assign(parts.meas.rhr, r.rhr); Object.assign(parts.meas.weight, r.weight); parts.meas.metrics.push(...r.metrics); })) break;
          if (!await attempt("sleep", cs, async () => { const r = await fetchSleep(tokens, cs, ce); Object.entries(r).forEach(([day, v]) => { const rec = normalizeSleep(day, v); parts.sleep[day] = mergeSleep(parts.sleep[day] || {}, rec); }); })) break;
          if (!await attempt("steps", cs, async () => { const r = await fetchSteps(tokens, cs, ce, false); Object.entries(r).forEach(([day, v]) => { if (!parts.steps[day] || num(v.steps) > num(parts.steps[day].steps)) parts.steps[day] = v; }); })) break;
          if (!await attempt("workouts", cs, async () => { parts.workouts.push(...await fetchWorkouts(tokens, cs, ce, false)); })) break;
        }
        parts.requestCount = requestState(tokens).used;
        return jok(assemblePayload(parts));
      } catch (e) { return jerr(e.message || "Backfill failed", 500); }
    }

    // Plain-text sync report (counts only, no sensitive data)
    if (url.pathname === "/report") {
      if (!(await tokenOk(url.searchParams.get("token") || "", c.sync_token))) return jerr("Invalid or missing token", 401);
      try {
        if (!env.WITHINGS_KV) return txt("KV binding missing");
        const d = await buildPayload(env);
        await env.WITHINGS_KV.put(CACHE_KEY, JSON.stringify({ t: Math.floor(Date.now() / 1000), d }));
        return txt([
          "=== withings-sync " + VERSION + " report ===",
          "account profile: " + (d.user ? (d.user.sex || "sex not set") + ", birthdate " + (d.user.birthdate || "not set") : "not returned by User API"),
          "rhr days: " + d.rhr.length,
          "weight days: " + d.weight.length,
          "body measures: " + d.measures.length,
          "devices: " + d.devices.map((x) => x.model + " (model " + x.model_id + ")").join(", "),
          "sleep days: " + d.sleep.length,
          "step days: " + d.steps.length,
          "workouts: " + d.workouts.length,
          "workouts with duration: " + d.workouts.filter((w) => w.duration > 0).length,
          "hrv nights: " + d.hrv.length,
          "intraday hours: " + d.intraday.length,
          "intraday samples: " + d.intradaySamples.length,
          "sleep HR samples: " + (d.sleepSamples || []).length,
          "intraday metric series: " + Object.keys(d.intradayMetrics || {}).join(", "),
          "sleep metric series: " + Object.keys(d.sleepMetrics || {}).join(", "),
          "Withings API calls: " + (d.requestCount || 0),
          "stop reason: " + (d.stopReason || "none"),
          "retry after: " + (d.retryAfter || "not set"),
          "cache refreshed by this report",
          "partial: " + (d.partial && d.partial.length ? d.partial.join(" | ") : "none"),
        ].join("\n"));
      } catch (e) { return txt("REPORT ERROR: " + (e.message || e)); }
    }

    if (url.pathname === "/api/measurements") {
      if (!(await tokenOk(url.searchParams.get("token") || "", c.sync_token))) return jerr("Invalid or missing token", 401);
      try {
        if (!env.WITHINGS_KV) return jerr("KV binding missing: add a binding named WITHINGS_KV, then Deploy", 500);
        const refresh = url.searchParams.get("refresh") === "1";
        const cached = refresh ? null : await cachedPayload(env);
        if (cached) return jok(cached);
        const d = await buildPayload(env);
        await env.WITHINGS_KV.put(CACHE_KEY, JSON.stringify({ t: Math.floor(Date.now() / 1000), d }));
        return jok(d);
      } catch (e) { return jerr(e.message || "Sync failed", 500); }
    }

    return new Response("Withings sync service " + VERSION + ". See withings/README.md in the cardio-vo2-tracker repo.", { headers: CORS });
  },
};

