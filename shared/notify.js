/**
 * Notifications: who gets told what, and when. Used by the app API (pokes,
 * friend requests, and the "pulled ahead" check right after a friend saves)
 * and by the connector Worker's 15-minute cron (score nudge, morning tasks,
 * Sunday recap, and the same "pulled ahead" check).
 *
 * KV: `push:<username>` { subs: [{ endpoint, keys, at }], kinds, nudgeAt,
 * morningAt } holds each device that turned notifications on and the
 * person's choices; `sent:<username>:<date>` (kept 3 days) records what has
 * already gone out for that day, so nothing repeats.
 *
 * Secrets, on both the Pages project and the Worker: VAPID_PUBLIC (the
 * base64url public key) and VAPID_PRIVATE (the private JWK as JSON).
 */

import { sendWebPush } from "./push.js";
import { getUser, getSocial, getPrefs, readDays, readTaskList, nextDate } from "./store.js";
import { localNow, todayFor, dayClock, viewSlots, tally } from "./days.js";

export const KINDS = ["nudge", "morning", "poke", "request", "recap", "ahead"];
export const DEFAULTS = { nudgeAt: "21:30", morningAt: "08:00" };
const MAX_DEVICES = 10;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const SUBJECT = "https://usekyme.pages.dev";
const WINDOW_MIN = 180; // a scheduled one still goes out this late, if the cron was slow
const PCT_GAP = 25; // the friend is at least this many points ahead
const PCT_GOOD = 67; // and is having a good day themselves
const PCT_MIN_H = 3; // both have scored at least this much time

/* Every notification's words, in one place. */
export const TEXT = {
  nudge: ({ friend, fp }) => ({
    title: "Score your day",
    body: !friend ? "You haven't scored today." : fp == null ? `You haven't scored today. Neither has ${friend}.` : `You haven't scored today. ${friend}'s at ${fp}%.`,
  }),
  morning: ({ tasks }) => ({
    title: `${tasks.length} ${tasks.length === 1 ? "task" : "tasks"} for today`,
    body: tasks.slice(0, 3).map((t) => t.text + (t.overdue ? " (overdue)" : "")).join(", ") + (tasks.length > 3 ? `, +${tasks.length - 3} more` : ""),
  }),
  poke: ({ from, theirP, myP }) => ({
    title: `${from} poked you`,
    body: theirP == null ? "Lock in." : myP == null ? `${from}'s at ${theirP}% today. You haven't scored yet.` : `${from}'s at ${theirP}% today. You're at ${myP}%.`,
  }),
  request: ({ from }) => ({ title: "Friend request", body: `${from} wants to add you on kyme.` }),
  recap: ({ p, delta, friend, fp }) => ({
    title: "Your week",
    body: `${p}% signal${delta == null ? "" : ` (${delta >= 0 ? "+" : ""}${delta} vs last week)`}.${friend && fp != null ? ` ${friend}: ${fp}%.` : ""}`,
  }),
  gap: ({ friend, fp, myP }) => ({ title: `${friend}'s at ${fp}% today`, body: `You're at ${myP}%. Lock in.` }),
  test: () => ({ title: "Notifications are on", body: "This is how kyme will reach you on this device." }),
};

/* ---------------- settings and devices ---------------- */

export async function getPush(env, name) {
  const v = (await env.LEDGER.get(`push:${name}`, "json")) || {};
  const kinds = {};
  for (const k of KINDS) kinds[k] = !(v.kinds && v.kinds[k] === false);
  return {
    subs: Array.isArray(v.subs) ? v.subs : [],
    kinds,
    nudgeAt: HHMM.test(v.nudgeAt || "") ? v.nudgeAt : DEFAULTS.nudgeAt,
    morningAt: HHMM.test(v.morningAt || "") ? v.morningAt : DEFAULTS.morningAt,
  };
}
const putPush = (env, name, rec) => env.LEDGER.put(`push:${name}`, JSON.stringify(rec));

function cleanSub(s) {
  if (!s || typeof s.endpoint !== "string" || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 1000) return null;
  const k = s.keys || {};
  const ok = (x) => typeof x === "string" && /^[A-Za-z0-9_\-=]{8,200}$/.test(x);
  if (!ok(k.p256dh) || !ok(k.auth)) return null;
  return { endpoint: s.endpoint, keys: { p256dh: k.p256dh, auth: k.auth }, at: new Date().toISOString() };
}

export async function addDevice(env, name, sub) {
  const s = cleanSub(sub);
  if (!s) return null;
  const rec = await getPush(env, name);
  rec.subs = [...rec.subs.filter((x) => x.endpoint !== s.endpoint), s].slice(-MAX_DEVICES);
  await putPush(env, name, rec);
  return rec;
}

export async function removeDevice(env, name, endpoint) {
  const rec = await getPush(env, name);
  rec.subs = rec.subs.filter((x) => x.endpoint !== endpoint);
  if (rec.subs.length) await putPush(env, name, rec);
  else await env.LEDGER.put(`push:${name}`, JSON.stringify({ ...rec, subs: [] }));
  return rec;
}

export async function setChoices(env, name, body) {
  const rec = await getPush(env, name);
  if (body.kinds && typeof body.kinds === "object") for (const k of KINDS) if (typeof body.kinds[k] === "boolean") rec.kinds[k] = body.kinds[k];
  if (HHMM.test(body.nudgeAt || "")) rec.nudgeAt = body.nudgeAt;
  if (HHMM.test(body.morningAt || "")) rec.morningAt = body.morningAt;
  await putPush(env, name, rec);
  return rec;
}

/* ---------------- sending ---------------- */

/* Send one message to every device of `name`. `kind` must be switched on
   (none for a test). Devices the push service says are gone are dropped.
   Returns how many devices took it. */
export async function deliver(env, name, msg, { kind, url = "/", tag, rec } = {}) {
  if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE) return 0;
  rec = rec || (await getPush(env, name));
  if (!rec.subs.length || (kind && !rec.kinds[kind])) return 0;
  const vapid = { publicKey: env.VAPID_PUBLIC, privateKey: env.VAPID_PRIVATE, subject: env.VAPID_SUBJECT || SUBJECT };
  const payload = JSON.stringify({ title: msg.title, body: msg.body, url, tag: tag || kind || "kyme" });
  const results = await Promise.all(rec.subs.map((s) => sendWebPush(s, payload, vapid, { ttl: 6 * 3600, urgency: "normal" }).catch(() => ({ ok: false }))));
  const gone = rec.subs.filter((_, i) => results[i].gone).map((s) => s.endpoint);
  if (gone.length) {
    const fresh = await getPush(env, name);
    fresh.subs = fresh.subs.filter((s) => !gone.includes(s.endpoint));
    await putPush(env, name, fresh);
  }
  return results.filter((r) => r.ok).length;
}

/* ---------------- state for one run ---------------- */

/* Caches reads within one request or cron run. */
export function makeCtx(env, at = Date.now()) {
  const memo = new Map();
  const once = (k, f) => { if (!memo.has(k)) memo.set(k, f()); return memo.get(k); };
  return {
    env, at,
    user: (n) => once(`u:${n}`, () => getUser(env, n)),
    social: (n) => once(`s:${n}`, () => getSocial(env, n)),
    prefs: (n) => once(`p:${n}`, () => getPrefs(env, n)),
    push: (n) => once(`push:${n}`, () => getPush(env, n)),
    days: (n) => once(`d:${n}`, async () => { const u = await getUser(env, n); return u ? readDays(env, u) : {}; }),
    async today(n) {
      const prefs = await this.prefs(n);
      const date = todayFor(prefs, at);
      return { prefs, date, t: tally(viewSlots(await this.days(n), date, prefs)) };
    },
  };
}

const sentKey = (name, date) => `sent:${name}:${date}`;
const getSent = async (env, name, date) => (await env.LEDGER.get(sentKey(name, date), "json")) || {};
const putSent = (env, name, date, v) => env.LEDGER.put(sentKey(name, date), JSON.stringify(v), { expirationTtl: 3 * 86400 });

/* Inside this person's day hours (pokes, requests and "ahead" alerts only go
   out then). Without a known time zone, assume yes. */
function awake(prefs, at, { after = 0, before = 0 } = {}) {
  if (!prefs.tz) return after === 0 && before === 0;
  const c = dayClock(prefs, at);
  return c.inside && c.since >= after && c.since <= c.len - before;
}

/* ---------------- events ---------------- */

export async function notifyRequest(env, to, from, at = Date.now()) {
  const ctx = makeCtx(env, at);
  if (!awake(await ctx.prefs(to), ctx.at)) return 0;
  return deliver(env, to, TEXT.request({ from }), { kind: "request", url: "/?view=settings" });
}

export async function notifyPoke(env, to, from, at = Date.now()) {
  const ctx = makeCtx(env, at);
  if (!awake(await ctx.prefs(to), ctx.at)) return { sent: 0, quiet: true };
  const [them, me] = await Promise.all([ctx.today(from), ctx.today(to)]);
  const sent = await deliver(env, to, TEXT.poke({ from, theirP: them.t.p, myP: me.t.p }), { kind: "poke", url: `/?view=score&who=${from}`, tag: `poke-${from}` });
  return { sent, quiet: false };
}

/* Tell `to` when their friend `other` is having a good day (67%+) and is
   25+ points ahead of them, once both have scored 3h+. Once a day per
   friend, and only between 2 hours after `to`'s day starts and 1 hour
   before it ends. */
export async function checkAhead(ctx, to, other) {
  const { env, at } = ctx;
  const rec = await ctx.push(to);
  if (!rec.subs.length || !rec.kinds.ahead) return 0;
  const prefs = await ctx.prefs(to);
  if (!prefs.tz || !awake(prefs, at, { after: 120, before: 60 })) return 0;
  const [me, them] = await Promise.all([ctx.today(to), ctx.today(other)]);
  const sent = await getSent(env, to, me.date);
  if (sent.ahead && sent.ahead[other]) return 0;
  const fp = them.t.p, myP = me.t.p;
  if (fp == null || myP == null || fp < PCT_GOOD || fp - myP < PCT_GAP) return 0;
  if (them.t.s + them.t.n < PCT_MIN_H || me.t.s + me.t.n < PCT_MIN_H) return 0;
  await putSent(env, to, me.date, { ...sent, ahead: { ...(sent.ahead || {}), [other]: at } });
  return deliver(env, to, TEXT.gap({ friend: other, fp, myP }), { kind: "ahead", url: `/?view=score&who=${other}`, tag: `ahead-${other}`, rec });
}

/* After `name` saves their day: check each friend who might now be behind. */
export async function afterSave(env, name) {
  const ctx = makeCtx(env);
  const social = await ctx.social(name);
  let n = 0;
  for (const f of social.friends) n += await checkAhead(ctx, f, name).catch(() => 0);
  return n;
}

/* ---------------- the schedule (cron, every 15 minutes) ---------------- */

const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const due = (nowMin, hhmm) => (nowMin - minutesOf(hhmm) + 1440) % 1440 < WINDOW_MIN;

async function bestFriendToday(ctx, friends) {
  let best = null;
  for (const f of friends) {
    const t = (await ctx.today(f)).t;
    if (!best || (t.p ?? -1) > (best.p ?? -1)) best = { name: f, p: t.p };
  }
  return best;
}

async function weekScore(ctx, name, endDate) {
  const prefs = await ctx.prefs(name);
  const days = await ctx.days(name);
  const sum = (from) => {
    let s = 0, n = 0;
    for (let i = 0; i < 7; i++) { const t = tally(viewSlots(days, nextDate(endDate, -(from + i)), prefs)); s += t.s; n += t.n; }
    return s + n ? Math.round((100 * s) / (s + n)) : null;
  };
  return { now: sum(0), prev: sum(7) };
}

/* What's on deck this morning: overdue, due today, or pinned. */
export function morningTasks(list, today) {
  return (list.items || [])
    .filter((t) => !t.done && ((t.due && t.due <= today) || t.pin))
    .map((t) => ({ text: t.text, overdue: !!t.due && t.due < today, due: t.due || "9999" }))
    .sort((a, b) => (a.overdue === b.overdue ? a.due.localeCompare(b.due) : a.overdue ? -1 : 1));
}

export async function runSchedule(env, at = Date.now()) {
  const ctx = makeCtx(env, at);
  const names = [];
  let cursor;
  do {
    const page = await env.LEDGER.list({ prefix: "push:", cursor });
    for (const k of page.keys) names.push(k.name.slice(5));
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);

  const out = { people: 0, sent: 0 };
  for (const name of names) {
    try {
      const rec = await ctx.push(name);
      if (!rec.subs.length) continue;
      const prefs = await ctx.prefs(name);
      if (!prefs.tz) continue;
      out.people++;
      const local = localNow(prefs.tz, at);
      const nowMin = local.h * 60 + local.m;
      const me = await ctx.today(name);
      const sent = await getSent(env, name, me.date);
      const mark = {};
      const friends = (await ctx.social(name)).friends;

      if (rec.kinds.nudge && !sent.nudge && due(nowMin, rec.nudgeAt)) {
        mark.nudge = 1;
        if (me.t.p == null) {
          const f = await bestFriendToday(ctx, friends);
          out.sent += await deliver(env, name, TEXT.nudge({ friend: f && f.name, fp: f && f.p }), { kind: "nudge", url: "/?view=score", rec });
        }
      }
      if (rec.kinds.morning && !sent.morning && due(nowMin, rec.morningAt)) {
        mark.morning = 1;
        const user = await ctx.user(name);
        const list = user ? await readTaskList(env, user.store) : null;
        const tasks = list ? morningTasks(list, me.date) : [];
        if (tasks.length) out.sent += await deliver(env, name, TEXT.morning({ tasks }), { kind: "morning", url: "/?view=tasks", rec });
      }
      if (rec.kinds.recap && !sent.recap && local.dow === 0 && due(nowMin, "18:00")) {
        mark.recap = 1;
        const w = await weekScore(ctx, name, me.date);
        if (w.now != null) {
          let friend = null, fp = null;
          for (const f of friends) { const fw = await weekScore(ctx, f, (await ctx.today(f)).date); if (fw.now != null && (fp == null || fw.now > fp)) { friend = f; fp = fw.now; } }
          out.sent += await deliver(env, name, TEXT.recap({ p: w.now, delta: w.prev == null ? null : w.now - w.prev, friend, fp }), { kind: "recap", url: "/?view=analysis", rec });
        }
      }
      if (Object.keys(mark).length) await putSent(env, name, me.date, { ...(await getSent(env, name, me.date)), ...mark });
      for (const f of friends) out.sent += await checkAhead(ctx, name, f).catch(() => 0);
    } catch (e) {
      console.log("schedule", name, e && e.message);
    }
  }
  return out;
}
