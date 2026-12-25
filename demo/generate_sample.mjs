#!/usr/bin/env node
/**
 * generate_sample.mjs — deterministic, 100 % SYNTHETIC vote-log generator for the demo.
 *
 * Every row is fabricated by this script. There are no real voters, votes,
 * addresses, e-mails, cookies or database rows anywhere in the output.
 *
 * The timing shape of `demo-entry-main-burst` approximates the anonymised
 * aggregate figures published in the public technical note
 * https://doi.org/10.5281/zenodo.25527930 (117 votes; 89 votes in 796 s with
 * 70 inside one 10-minute bucket; a second 22-vote window) so the demo
 * exercises the same pattern the detector was written for. The other entries
 * are ordinary synthetic traffic of the same shape as the note's anonymised
 * comparison entries.
 *
 * Usage:
 *   node demo/generate_sample.mjs            # writes demo/sample_votes.csv
 *   node demo/generate_sample.mjs --stdout   # print CSV to stdout
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_FILE = path.join(HERE, 'sample_votes.csv');

const KST_MS = 9 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const WINDOW_MS = 10 * 60 * 1000;
const SPAN_START = Date.UTC(2026, 11, 12, 0, 0, 0) - KST_MS; // 2026-12-12 00:00 KST
const SPAN_END = Date.UTC(2026, 11, 22, 21, 0, 0) - KST_MS; // 2026-12-22 21:00 KST

/* ───────────── deterministic PRNG (mulberry32) ───────────── */

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const randInt = (r, min, max) => min + Math.floor(r() * (max - min + 1));
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];
const range = (r, a, b) => a + r() * (b - a);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* ───────────── time helpers (KST = UTC+9) ───────────── */

/** KST wall clock → epoch ms */
function kst(y, mo, d, h, mi, s) {
  return Date.UTC(y, mo - 1, d, h - 9, mi, s);
}

/** epoch ms → ISO 8601 with +09:00 */
function isoKst(ms) {
  return `${new Date(ms + KST_MS).toISOString().slice(0, 19)}+09:00`;
}

/* ───────────── synthetic pseudonyms (not derived from anything real) ───────────── */

function fpFor(voterId) {
  let h = 0x811c9dc5;
  for (let i = 0; i < voterId.length; i++) {
    h ^= voterId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `fp-${(h >>> 0).toString(16).padStart(8, '0')}`;
}

const UA_WEIGHTS = [
  ['mobile_safari', 0.55],
  ['mobile_chrome', 0.25],
  ['desktop_chrome', 0.12],
  ['mobile_inapp_kakao', 0.05],
  ['desktop_edge', 0.03],
];
function pickUa(r) {
  let x = r();
  for (const [cls, w] of UA_WEIGHTS) {
    if (x < w) return cls;
    x -= w;
  }
  return 'mobile_safari';
}

/* ───────────── behaviour sampler ───────────── */

function drawBehavior(r, { fastProb = 0.35, clickProb = 0.25 } = {}) {
  if (r() < fastProb) return { viewDeltaS: randInt(r, 0, 2), clickedBefore: r() < clickProb };
  const delta = Math.round(3 + Math.pow(r(), 2.2) * 240); // 3..243 s, skewed short
  return { viewDeltaS: delta, clickedBefore: r() < clickProb + 0.05 };
}

/* ───────────── window / bucket helpers ───────────── */

function maxWindowCount(times) {
  const s = [...times].sort((a, b) => a - b);
  let l = 0;
  let best = 0;
  for (let r = 0; r < s.length; r++) {
    while (s[r] - s[l] >= WINDOW_MS) l++;
    if (r - l + 1 > best) best = r - l + 1;
  }
  return best;
}

function nearCount(times, t) {
  let n = 0;
  for (const x of times) if (Math.abs(x - t) < WINDOW_MS) n++;
  return n;
}

/* ───────────── row assembly ───────────── */

const sharedVoters = []; // { id, fp } of voters reused across entries

function buildRows(code, timeEntries, r, behaviorDefault) {
  timeEntries.sort((a, b) => a.ts - b.ts);
  const entryVoters = [];
  const rows = [];
  let n = 0;

  for (const te of timeEntries) {
    n++;
    const day = Math.floor((te.ts + KST_MS) / DAY_MS);
    let voterId = null;
    let fp = null;

    if (sharedVoters.length > 0 && r() < 0.1) {
      const sv = pick(r, sharedVoters);
      voterId = sv.id;
      fp = sv.fp;
    } else if (entryVoters.length > 0 && r() < 0.28) {
      const cand = pick(r, entryVoters);
      if (!cand.days.has(day)) {
        voterId = cand.id;
        cand.days.add(day);
      }
    }
    if (!voterId) {
      voterId = `v-${code}${String(n).padStart(3, '0')}`;
      entryVoters.push({ id: voterId, days: new Set([day]) });
    }
    if (!fp) fp = fpFor(voterId);

    const behavior = te.behavior ?? behaviorDefault(r, te);
    rows.push({
      entry_id: `demo-entry-${code}`,
      ts: te.ts,
      voter_id: voterId,
      view_delta_s: behavior.viewDeltaS,
      clicked_before: behavior.clickedBefore,
      fingerprint: fp,
      ua_class: te.uaClass ?? pickUa(r),
    });
  }

  // expose a slice of this entry's voters so later entries share some traffic
  for (let i = 0; i < entryVoters.length; i += 4) {
    sharedVoters.push({ id: entryVoters[i].id, fp: fpFor(entryVoters[i].id) });
  }
  return rows;
}

/* ───────────── normal traffic generator ───────────── */

function genNormalEntry(spec, r) {
  const times = [];

  // 1) hot buckets that reach exactly `cap` votes inside one 10-minute bucket
  let clusters = 0;
  let guard = 0;
  while (clusters < spec.clusters && guard++ < 5000) {
    const bucketStart = Math.floor(range(r, SPAN_START, SPAN_END - WINDOW_MS) / WINDOW_MS) * WINDOW_MS;
    const offsets = new Set();
    while (offsets.size < spec.cap) offsets.add(randInt(r, 0, 599) * 1000);
    const clusterTimes = [...offsets].map((o) => bucketStart + o);
    if (maxWindowCount([...times, ...clusterTimes]) > spec.cap) continue;
    times.push(...clusterTimes);
    clusters++;
  }

  // 2) scatter the rest anywhere the 10-minute window stays <= cap
  let fillGuard = 0;
  while (times.length < spec.total && fillGuard++ < 200000) {
    const t = Math.floor(range(r, SPAN_START, SPAN_END));
    if (nearCount(times, t) >= spec.cap) continue;
    times.push(t);
  }
  if (times.length !== spec.total) throw new Error(`generator could not fill ${spec.id}`);

  const rows = buildRows(spec.code, times.map((ts) => ({ ts })), r, (rng) => drawBehavior(rng));

  // a couple of fingerprints reused by a different voter on the same entry
  if (spec.fpCollisions) {
    for (let k = 0; k < spec.fpCollisions; k++) {
      const a = rows[Math.floor(r() * rows.length)];
      const b = rows[Math.floor(r() * rows.length)];
      if (a !== b && a.voter_id !== b.voter_id) b.fingerprint = a.fingerprint;
    }
  }
  return rows;
}

/* ───────────── hot-burst entries (explicit timing shape) ───────────── */

const ZONE = WINDOW_MS; // keep scatter votes at least one window away from a burst

function genElevatedEntry(r) {
  const burstTimes = [
    kst(2026, 12, 21, 21, 2, 10),
    kst(2026, 12, 21, 21, 2, 11),
    kst(2026, 12, 21, 21, 2, 12),
    kst(2026, 12, 21, 21, 3, 40),
    kst(2026, 12, 21, 21, 4, 5),
    kst(2026, 12, 21, 21, 4, 6),
    kst(2026, 12, 21, 21, 6, 50),
    kst(2026, 12, 21, 21, 8, 12),
    kst(2026, 12, 21, 21, 9, 30),
    kst(2026, 12, 21, 21, 11, 38),
  ];
  const burstDeltas = [0, 1, 25, 40, 0, 2, 90, 18, 35, 12];
  const burstClicks = [false, false, true, false, false, true, false, false, false, false];

  const entries = burstTimes.map((ts, i) => ({ ts, behavior: { viewDeltaS: burstDeltas[i], clickedBefore: burstClicks[i] } }));
  const zoneLo = burstTimes[0] - ZONE;
  const zoneHi = burstTimes[burstTimes.length - 1] + ZONE;

  const scatterTimes = [];
  let guard = 0;
  while (scatterTimes.length < 18 && guard++ < 200000) {
    const t = Math.floor(range(r, SPAN_START, SPAN_END));
    if (t >= zoneLo && t <= zoneHi) continue;
    if (nearCount(scatterTimes, t) >= 2) continue;
    scatterTimes.push(t);
  }
  for (const ts of scatterTimes) entries.push({ ts });
  return buildRows('elevated', entries, r, (rng) => drawBehavior(rng));
}

function genShortBurstEntry(r) {
  const start = kst(2026, 12, 21, 20, 0, 0);
  const entries = [];
  for (let i = 0; i < 16; i++) {
    entries.push({
      ts: start + i * 3000, // one vote every 3.0 s for 45 s
      behavior: { viewDeltaS: r() < 0.5 ? 0 : 1, clickedBefore: false },
    });
  }
  const zoneLo = start - ZONE;
  const zoneHi = start + 45_000 + ZONE;

  const scatterTimes = [];
  let guard = 0;
  while (scatterTimes.length < 8 && guard++ < 200000) {
    const t = Math.floor(range(r, SPAN_START, SPAN_END));
    if (t >= zoneLo && t <= zoneHi) continue;
    if (nearCount(scatterTimes, t) >= 1) continue;
    scatterTimes.push(t);
  }
  for (const ts of scatterTimes) entries.push({ ts });
  return buildRows('short-burst', entries, r, (rng) => drawBehavior(rng));
}

function genMainBurstEntry(r) {
  const entries = [];

  /* organic votes: 6 (Dec 18 ×1, Dec 19 ×4, Dec 22 03:13 ×1) */
  const organic = [
    kst(2026, 12, 18, 14, 22, 10),
    kst(2026, 12, 19, 9, 10, 44),
    kst(2026, 12, 19, 11, 45, 2),
    kst(2026, 12, 19, 15, 2, 31),
    kst(2026, 12, 19, 20, 31, 18),
    kst(2026, 12, 22, 3, 13, 7),
  ];
  const organicDeltas = [38, 120, 64, 210, 92, 27];
  organic.forEach((ts, i) => entries.push({ ts, behavior: { viewDeltaS: organicDeltas[i], clickedBefore: i === 1 } }));

  /* window 1 — 22 votes in 431 s (Dec 20 19:28:33 → 19:35:44 KST), median gap 12 s */
  const w1Start = kst(2026, 12, 20, 19, 28, 33);
  const w1Gaps = [14, 27, 41, 15, 12, 10, 14, 6, 12, 12, 8, 10, 5, 12, 20, 30, 12, 35, 60, 12, 64];
  const w1Times = [w1Start];
  for (const g of w1Gaps) w1Times.push(w1Times[w1Times.length - 1] + g * 1000);
  if (w1Times.length !== 22) throw new Error('window 1 must hold 22 votes');
  const w1Fast = shuffle(r, [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2]);
  const w1Slow = shuffle(r, [5, 8, 12, 18, 25, 31, 45]);
  const w1Deltas = shuffle(r, [...w1Fast, ...w1Slow]);
  w1Times.forEach((ts, i) => {
    entries.push({ ts, behavior: { viewDeltaS: w1Deltas[i], clickedBefore: i === 19 } });
  });

  /* window 2 — 89 votes in 796 s (Dec 22 12:06:39 → 12:19:55 KST), 70 in bucket 12:10 */
  const minuteCounts = [2, 5, 6, 6, 7, 5, 8, 6, 0, 10, 11, 2, 10, 11]; // 12:06 .. 12:19 KST
  const w2Times = [];
  for (let m = 0; m < minuteCounts.length; m++) {
    const c = minuteCounts[m];
    if (c === 0) continue;
    const minute = 6 + m;
    const startSec = m === 0 ? 39 : 0;
    const endSec = m === 13 ? 55 : m === 3 ? 45 : 59; // min 09 ends :45 so it stays out of the 12:09:55+ window
    const span = endSec - startSec;
    const spacing = span / c;
    let prev = startSec - 1;
    for (let i = 0; i < c - 1; i++) {
      const base = startSec + spacing * (i + 0.5);
      const jitter = (r() - 0.5) * spacing * 0.5;
      let sec = clamp(Math.round(base + jitter), startSec, endSec - 1);
      if (sec <= prev) sec = prev + 1;
      prev = sec;
      w2Times.push(kst(2026, 12, 22, 12, minute, 0) + sec * 1000);
    }
    w2Times.push(kst(2026, 12, 22, 12, minute, 0) + endSec * 1000); // pin the last vote of the minute
  }
  if (w2Times.length !== 89) throw new Error('window 2 must hold 89 votes');

  // view→vote delays: 81 within 2 s (10 same-second), 84 within 3 s, median 1 s
  const w2Deltas = shuffle(r, [
    ...Array(10).fill(0),
    ...Array(38).fill(1),
    ...Array(33).fill(2),
    ...Array(3).fill(3),
    4, 6, 9, 15, 40,
  ]);
  w2Times.forEach((ts, i) => {
    entries.push({ ts, behavior: { viewDeltaS: w2Deltas[i], clickedBefore: false } });
  });

  return buildRows('main-burst', entries, r, (rng) => drawBehavior(rng));
}

function shuffle(r, arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ───────────── build all entries ───────────── */

function generate() {
  sharedVoters.length = 0;
  const all = [];

  const normalSpecs = [
    { id: 'a', code: 'a', total: 104, cap: 4, clusters: 4, seed: 101 },
    { id: 'b', code: 'b', total: 100, cap: 5, clusters: 3, seed: 202 },
    { id: 'c', code: 'c', total: 53, cap: 6, clusters: 2, seed: 303, fpCollisions: 2 },
    { id: 'd', code: 'd', total: 46, cap: 6, clusters: 2, seed: 404 },
    { id: 'e', code: 'e', total: 32, cap: 3, clusters: 2, seed: 505 },
    { id: 'f', code: 'f', total: 28, cap: 2, clusters: 2, seed: 606 },
    { id: 'g', code: 'g', total: 21, cap: 2, clusters: 1, seed: 707 },
    { id: 'h', code: 'h', total: 18, cap: 2, clusters: 1, seed: 808 },
    { id: 'i', code: 'i', total: 12, cap: 2, clusters: 1, seed: 909 },
    { id: 'j', code: 'j', total: 9, cap: 1, clusters: 0, seed: 1010 },
    { id: 'k', code: 'k', total: 7, cap: 1, clusters: 0, seed: 1111 },
  ];
  for (const spec of normalSpecs) all.push(...genNormalEntry(spec, mulberry32(spec.seed)));

  all.push(...genElevatedEntry(mulberry32(20261221)));
  all.push(...genShortBurstEntry(mulberry32(20261222)));
  all.push(...genMainBurstEntry(mulberry32(20261223)));

  all.sort((a, b) => a.ts - b.ts || a.entry_id.localeCompare(b.entry_id));
  return all;
}

/* ───────────── CSV output ───────────── */

function toCsv(rows) {
  const header = 'entry_id,ts,voter_id,view_delta_s,clicked_before,fingerprint,ua_class';
  const lines = rows.map((r) =>
    [r.entry_id, isoKst(r.ts), r.voter_id, r.view_delta_s, r.clicked_before ? 'true' : 'false', r.fingerprint, r.ua_class].join(',')
  );
  return `${header}\n${lines.join('\n')}\n`;
}

const rows = generate();
const csv = toCsv(rows);

if (process.argv.includes('--stdout')) {
  process.stdout.write(csv);
} else {
  writeFileSync(OUT_FILE, csv, 'utf8');
  console.log(`wrote ${rows.length} synthetic votes → ${path.relative(process.cwd(), OUT_FILE)}`);
}
