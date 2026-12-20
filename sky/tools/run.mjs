// Yunar Sky — фоновая служба (GitHub Actions, каждые 3 часа):
// 1) считает точный прогноз для Андижана по нескольким мировым моделям (в том числе ИИ-моделям) → out/andijan.json
// 2) отправляет уведомления о дожде, снеге и грозе тем, кто включил их в приложении.
import fs from 'node:fs';
import webpush from 'web-push';

const API = process.env.SKY_API || 'https://api.open-meteo.com/v1/forecast';
const INBOX = process.env.SKY_INBOX || 'https://ntfy.sh/yunar-sky-inbox-k7q2m9x4';
const SITE = 'https://yusufrahmanovu7-dotcom.github.io/dokon/sky/';
const CITY = { lat: 40.7821, lon: 72.3442 };
const SD = '.sky-state', STATE = SD + '/state.json', OUT = 'out';
// Вес модели — по её общей точности (ECMWF — самая точная в мире).
const MOD = [
  { k: 'ecmwf', ids: ['ecmwf_ifs', 'ecmwf_ifs025'], w: 24 },
  { k: 'aifs', ids: ['ecmwf_aifs025_single', 'ecmwf_aifs025'], w: 20 },
  { k: 'ukmo', ids: ['ukmo_seamless', 'ukmo_global_deterministic_10km'], w: 14 },
  { k: 'icon', ids: ['icon_seamless', 'icon_global'], w: 14 },
  { k: 'gfs', ids: ['gfs_seamless', 'gfs_global'], w: 10 },
  { k: 'graphcast', ids: ['gfs_graphcast025'], w: 8 },
  { k: 'meteofrance', ids: ['meteofrance_seamless', 'meteofrance_arpege_world'], w: 6 },
  { k: 'gem', ids: ['gem_seamless', 'gem_global'], w: 4 },
];
const HV = 'temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,wind_gusts_10m';
const BV = HV + ',precipitation_probability,uv_index,is_day';
const DV = 'sunrise,sunset,uv_index_max,snowfall_sum';
const PUSH_HOSTS = /(^|\.)push\.apple\.com$|^fcm\.googleapis\.com$|(^|\.)push\.services\.mozilla\.com$|\.notify\.windows\.com$/;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const r1 = v => v == null ? null : Math.round(v * 10) / 10;
const rn = v => v == null ? null : Math.round(v);
const cat = c => c == null ? 'cloudy' : c <= 1 ? 'clear' : c == 2 ? 'partly' : c == 3 ? 'cloudy' : c <= 48 ? 'fog' : c <= 57 ? 'drizzle' : c <= 67 ? 'rain' : c <= 77 ? 'snow' : c <= 82 ? 'rain' : c <= 86 ? 'snow' : 'thunder';
const WET = { drizzle: 1, rain: 1, snow: 1, thunder: 1 };
function wstat(p) { let s = 0, w = 0; for (const [v, q] of p) { s += v * q; w += q } const m = s / w; let d = 0; for (const [v, q] of p) d += q * (v - m) ** 2; return [m, Math.sqrt(d / w)] }
function wmed(p) { const a = [...p].sort((x, y) => x[0] - y[0]), half = a.reduce((s, x) => s + x[1], 0) / 2; let acc = 0; for (const x of a) { acc += x[1]; if (acc >= half) return x[0] } return a[a.length - 1][0] }
const robust = (p, tol) => { if (tol && p.length >= 4) { const md = wmed(p); p = p.filter(x => Math.abs(x[0] - md) <= tol) } return wstat(p)[0] };

async function get(url, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      const j = await r.json().catch(() => ({}));
      if (r.status === 400) { const e = new Error(j.reason || 'bad request'); e.fatal = true; throw e }
      if (!r.ok || j.error) throw new Error(j.reason || 'HTTP ' + r.status);
      return j;
    } catch (e) { if (e.fatal || i >= tries) throw e; await sleep(5000 * i) }
  }
}

// ---- состояние (хранится в кэше GitHub Actions, в репозиторий не попадает) ----
fs.mkdirSync(SD, { recursive: true }); fs.mkdirSync(OUT, { recursive: true });
let state = {}; try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch {}
state.subs ||= []; state.sent ||= {};
if (!state.vapid) { state.vapid = webpush.generateVAPIDKeys(); console.log('Generated new VAPID keys') }
const save = () => fs.writeFileSync(STATE, JSON.stringify(state));
fs.writeFileSync(OUT + '/push.json', JSON.stringify({ key: state.vapid.publicKey }));
save();

// ---- новые подписки на уведомления ----
try {
  const txt = await (await fetch(`${INBOX}/json?poll=1&since=24h`, { signal: AbortSignal.timeout(20000) })).text();
  for (const line of txt.split('\n')) {
    let ev, m; try { ev = JSON.parse(line); m = JSON.parse(ev.message) } catch { continue }
    if (ev.event !== 'message' || !m || typeof m !== 'object') continue;
    if (typeof m.unsub === 'string') { state.subs = state.subs.filter(s => s.endpoint !== m.unsub); continue }
    const s = m.sub; let host = '';
    try { host = new URL(s.endpoint).hostname } catch { continue }
    if (m.key !== state.vapid.publicKey || !PUSH_HOSTS.test(host) || !s.keys?.p256dh || !s.keys?.auth) continue;
    if (!state.subs.some(x => x.endpoint === s.endpoint)) state.subs.push({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } });
  }
  state.subs = state.subs.slice(-50);
} catch (e) { console.log('inbox:', e.message) }
console.log('Subscribers:', state.subs.length);
save();

// ---- прогноз ----
const q = `latitude=${CITY.lat}&longitude=${CITY.lon}&timezone=auto&forecast_days=10&wind_speed_unit=ms`;
const b = await get(`${API}?${q}&hourly=${BV}&daily=${DV}`);
const H = b.hourly, N = H.time.length, ix = new Map(H.time.map((t, i) => [t, i]));
const VN = { t: 'temperature_2m', rh: 'relative_humidity_2m', at: 'apparent_temperature', p: 'precipitation', c: 'weather_code', cc: 'cloud_cover', ws: 'wind_speed_10m', wd: 'wind_direction_10m', wg: 'wind_gusts_10m' };
const M = [];
for (const m of MOD) for (const id of m.ids) {
  try {
    const r = await get(`${API}?${q}&hourly=${HV}&models=${id}`, 2), h = r.hourly || {};
    const pick = v => h[v] || h[v + '_' + id] || [];
    if (pick('temperature_2m').filter(v => v != null).length < 24) continue;
    const o = { k: m.k, id, w: m.w };
    for (const [k, v] of Object.entries(VN)) {
      const src = pick(v), a = new Array(N).fill(null);
      (h.time || []).forEach((t, j) => { const i = ix.get(t); if (i != null && src[j] != null) a[i] = src[j] });
      o[k] = a;
    }
    M.push(o); break;
  } catch (e) { console.log('model', id, '→', String(e.message).slice(0, 90)) }
}
if (!M.length) { const o = { k: 'best', id: 'best_match', w: 1 }; for (const [k, v] of Object.entries(VN)) o[k] = H[v] || new Array(N).fill(null); M.push(o) }
console.log('Models used:', M.map(m => m.id).join(', '));

const hb = (v, i) => H[v]?.[i] ?? null;
const blend = (k, i, tol) => { const p = []; for (const m of M) { const v = m[k][i]; if (v != null) p.push([v, m.w]) } return p.length ? robust(p, tol) : null };
function vote(i) {
  const w = {}; let tot = 0;
  for (const m of M) { const c = m.c[i]; if (c == null) continue; const k = cat(c); w[k] = (w[k] || 0) + m.w; tot += m.w }
  if (!tot) return null;
  let wetW = 0; for (const k in w) if (WET[k]) wetW += w[k];
  const useWet = wetW / tot >= .5; let best = null;
  for (const k in w) if (!!WET[k] === useWet && (best == null || w[k] > w[best])) best = k;
  let rc = null, rw = -1; for (const m of M) { const c = m.c[i]; if (c != null && cat(c) === best && m.w > rw) { rw = m.w; rc = c } }
  return rc;
}
const T = [], AT = [], RH = [], P = [], PP = [], C = [], CC = [], WS = [], WG = [], WD = [];
for (let i = 0; i < N; i++) {
  T[i] = blend('t', i, 4) ?? hb('temperature_2m', i);
  AT[i] = blend('at', i, 5) ?? hb('apparent_temperature', i) ?? T[i];
  RH[i] = blend('rh', i) ?? hb('relative_humidity_2m', i);
  P[i] = blend('p', i) ?? hb('precipitation', i) ?? 0;
  CC[i] = blend('cc', i) ?? hb('cloud_cover', i);
  WS[i] = blend('ws', i) ?? hb('wind_speed_10m', i);
  WG[i] = blend('wg', i) ?? hb('wind_gusts_10m', i);
  let x = 0, y = 0;
  for (const m of M) { const d = m.wd[i]; if (d != null) { const q2 = m.w * ((m.ws[i] ?? 1) + .1); x += q2 * Math.sin(d * Math.PI / 180); y += q2 * Math.cos(d * Math.PI / 180) } }
  WD[i] = (x || y) ? (Math.atan2(x, y) * 180 / Math.PI + 360) % 360 : hb('wind_direction_10m', i);
  let ww = 0, wet = 0; for (const m of M) { const v = m.p[i]; if (v != null) { ww += m.w; if (v >= .1) wet += m.w } }
  const mp = ww ? wet / ww * 100 : null, bp = hb('precipitation_probability', i);
  PP[i] = Math.round(mp == null ? (bp ?? 0) : bp == null ? mp : (mp + bp) / 2);
  C[i] = vote(i) ?? hb('weather_code', i) ?? 3;
}
const dates = b.daily.time, dayIdx = dates.map(d => H.time.map((t, i) => t.startsWith(d) ? i : -1).filter(i => i >= 0));
function dayCode(idx) {
  const wetH = idx.filter(i => WET[cat(C[i])] && PP[i] >= 40);
  if (wetH.length >= 2) {
    const cnt = {}; for (const i of wetH) { const k = cat(C[i]); cnt[k] = (cnt[k] || 0) + 1 }
    if (cnt.thunder) return 95;
    const k = Object.keys(cnt).sort((a, z) => cnt[z] - cnt[a])[0], tot = wetH.reduce((s, i) => s + (P[i] || 0), 0);
    return k === 'snow' ? (tot > 8 ? 75 : tot > 2 ? 73 : 71) : k === 'drizzle' ? 53 : (tot > 10 ? 65 : tot > 3 ? 63 : 61);
  }
  const dh = idx.filter(i => { const h = +H.time[i].slice(11, 13); return h >= 8 && h <= 18 }), use = dh.length ? dh : idx;
  if (use.filter(i => cat(C[i]) === 'fog').length >= 4) return 45;
  const cc = use.reduce((s, i) => s + (CC[i] ?? 50), 0) / use.length;
  return cc < 15 ? 0 : cc < 35 ? 1 : cc < 70 ? 2 : 3;
}
const D = { date: dates, max: [], min: [], p: [], pp: [], c: [], uv: b.daily.uv_index_max || [], rise: b.daily.sunrise || [], set: b.daily.sunset || [] };
dayIdx.forEach((idx, j) => {
  const mx = [], mn = [], ps = [];
  for (const m of M) {
    const v = idx.map(i => m.t[i]).filter(z => z != null);
    if (v.length >= 18) { mx.push([Math.max(...v), m.w]); mn.push([Math.min(...v), m.w]) }
    const pv = idx.map(i => m.p[i]).filter(z => z != null);
    if (pv.length >= 18) ps.push([pv.reduce((s, z) => s + z, 0), m.w]);
  }
  const tv = idx.map(i => T[i]).filter(z => z != null);
  D.max[j] = r1(mx.length ? robust(mx, 5) : Math.max(...tv));
  D.min[j] = r1(mn.length ? robust(mn, 5) : Math.min(...tv));
  D.p[j] = r1(ps.length ? wstat(ps)[0] : idx.reduce((s, i) => s + (P[i] || 0), 0));
  D.pp[j] = Math.max(0, ...idx.map(i => PP[i]));
  D.c[j] = dayCode(idx);
});
const out = {
  v: 2, updated: new Date().toISOString(), off: b.utc_offset_seconds || 0, start: H.time[0], models: M.length,
  h: { t: T.map(r1), at: AT.map(r1), rh: RH.map(rn), p: P.map(r1), pp: PP, c: C, ws: WS.map(r1), wd: WD.map(rn), wg: WG.map(r1), uv: (H.uv_index || []).map(r1), d: H.is_day || [] },
  d: D,
};
fs.writeFileSync(OUT + '/andijan.json', JSON.stringify(out));
console.log('Forecast saved:', N, 'hours,', dates.length, 'days');

// ---- уведомления: утром — о сегодняшнем дне, вечером — о завтрашнем ----
function alertFor(j) {
  const p = D.p[j] ?? 0, pp = D.pp[j] ?? 0, c = D.c[j], sn = b.daily.snowfall_sum?.[j] ?? 0, k = cat(c);
  const first = dayIdx[j].find(i => (P[i] ?? 0) >= .1 && PP[i] >= 50);
  const at = first != null ? `, примерно с ${H.time[first].slice(11, 13)}:00` : '';
  const when = j === 0 ? 'Сегодня' : 'Завтра', fmt = v => String(Math.round(v * 10) / 10).replace('.', ',');
  let type = null;
  if (c >= 95 && pp >= 50) type = 'storm';
  else if ((sn >= 1 || k === 'snow') && pp >= 60 && (sn >= 1 || p >= 1)) type = 'snow';
  else if (p >= 10 && pp >= 60) type = 'heavy';
  else if (p >= 2 && pp >= 75) type = 'rain';
  if (!type) return null;
  const t = {
    rain: [`☔ ${when} в Андижане дождь`, `Вероятность ${pp}%, до ${fmt(p)} мм${at}. Не забудьте зонт.`],
    heavy: [`🌧 ${when} в Андижане сильный дождь`, `До ${fmt(p)} мм, вероятность ${pp}%${at}. Будьте осторожны на дорогах.`],
    snow: [`❄️ ${when} в Андижане снег`, `${sn >= 1 ? `До ${fmt(sn)} см, в` : 'В'}ероятность ${pp}%${at}. Одевайтесь теплее.`],
    storm: [`⛈ ${when} в Андижане гроза`, `Вероятность ${pp}%${at}. По возможности оставайтесь в помещении.`],
  }[type];
  return { key: `${dates[j]}:${type}:${j}`, title: t[0], body: t[1] };
}
const lh = new Date(Date.now() + out.off * 1000).getUTCHours();
const target = process.env.SKY_FORCE_DAY != null ? +process.env.SKY_FORCE_DAY : lh >= 6 && lh <= 11 ? 0 : lh >= 18 && lh <= 23 ? 1 : -1;
if (target >= 0 && dates[target]) {
  const a = alertFor(target);
  console.log('Check', target === 0 ? 'today' : 'tomorrow', '→', a ? a.title : 'no alert');
  if (a && !state.sent[a.key]) {
    webpush.setVapidDetails(SITE, state.vapid.publicKey, state.vapid.privateKey);
    let ok = 0;
    for (const s of [...state.subs]) {
      try { await webpush.sendNotification(s, JSON.stringify({ title: a.title, body: a.body, tag: a.key, url: SITE }), { TTL: 6 * 3600, urgency: 'high' }); ok++ }
      catch (e) { console.log('push failed:', e.statusCode || e.message); if ([403, 404, 410].includes(e.statusCode)) state.subs = state.subs.filter(x => x.endpoint !== s.endpoint) }
    }
    state.sent[a.key] = Date.now();
    console.log('Alert sent to', ok, 'device(s)');
  }
}
for (const k in state.sent) if (Date.now() - state.sent[k] > 5 * 864e5) delete state.sent[k];
save();
