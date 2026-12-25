import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  analyzeVotes,
  computeRegularity,
  parseTimestamp,
  normalizeVote,
  resolveConfig,
  DEFAULT_CONFIG,
  SCHEMA_VERSION,
} from '../src/detect.js';
import { parseCsv } from '../src/csv.js';

/* ───────────── helpers ───────────── */

const DEMO_CSV = readFileSync(new URL('../demo/sample_votes.csv', import.meta.url), 'utf8');
const DEMO = parseCsv(DEMO_CSV).records;
const DEMO_REPORT = analyzeVotes(DEMO, { now: '2026-12-26T00:00:00Z' });
const BY_ID = Object.fromEntries(DEMO_REPORT.entries.map((e) => [e.entryId, e]));

const T0 = Date.parse('2026-12-20T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const vote = (entryId, tsMs, extra = {}) => ({ entryId, ts: iso(tsMs), ...extra });

/** `count` votes ending at baseMs, spaced by `gapS` seconds */
function cadence(entryId, baseMs, count, gapS, extra = {}) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(vote(entryId, baseMs - (count - 1 - i) * gapS * 1000, extra));
  return out;
}

/** Quiet peer entries: 5 votes each (so they are baseline-eligible) with a peak of 3 in one window */
function quietPeers(n) {
  const out = [];
  for (let p = 0; p < n; p++) {
    const base = T0 + p * 86_400_000;
    for (let i = 0; i < 3; i++) out.push(vote(`peer-${p}`, base + i * 60_000));
    out.push(vote(`peer-${p}`, base + 3 * 86_400_000));
    out.push(vote(`peer-${p}`, base + 4 * 86_400_000));
  }
  return out;
}

/* ───────────── config ───────────── */

test('resolveConfig: defaults are applied and returned as a fresh object', () => {
  const cfg = resolveConfig();
  assert.deepEqual(cfg, DEFAULT_CONFIG);
  assert.notEqual(cfg, DEFAULT_CONFIG);
  assert.equal(cfg.windowMinutes, 10);
  assert.equal(cfg.minWindowVotes, 10);
  assert.equal(cfg.regularity.pauseSeconds, 30);
  assert.ok(Object.isFrozen(DEFAULT_CONFIG));
});

test('resolveConfig: partial regularity override merges with defaults', () => {
  const cfg = resolveConfig({ regularity: { maxCv: 0.3 } });
  assert.equal(cfg.regularity.maxCv, 0.3);
  assert.equal(cfg.regularity.minGaps, DEFAULT_CONFIG.regularity.minGaps);
});

test('resolveConfig: rejects unknown keys and invalid ranges', () => {
  assert.throws(() => resolveConfig({ window: 5 }), /unknown config option: window/);
  assert.throws(() => resolveConfig({ regularity: { foo: 1 } }), /unknown config option: regularity\.foo/);
  assert.throws(() => resolveConfig({ burstRatio: 2, warnRatio: 3 }), /burstRatio must be >=/);
  assert.throws(() => resolveConfig({ windowMinutes: 0 }), RangeError);
  assert.throws(() => resolveConfig({ windowMinutes: '10' }), TypeError);
  assert.throws(() => resolveConfig({ minWindowVotes: 2.5 }), RangeError);
  assert.throws(() => resolveConfig({ minShareOfEntryVotes: 1.5 }), RangeError);
  assert.throws(() => resolveConfig({ regularity: { maxNormalizedEntropy: 2 } }), RangeError);
  assert.throws(() => resolveConfig(null), TypeError);
});

/* ───────────── timestamp + normalisation ───────────── */

test('parseTimestamp: ISO with offset, epoch seconds, epoch ms, Date, invalid', () => {
  const a = parseTimestamp('2026-12-22T12:10:05+09:00');
  assert.equal(a, Date.parse('2026-12-22T03:10:05Z'));
  assert.equal(parseTimestamp('2026-12-22T03:10:05Z'), a);
  assert.equal(parseTimestamp(a / 1000), a);
  assert.equal(parseTimestamp(a), a);
  assert.equal(parseTimestamp(new Date(a)), a);
  assert.ok(Number.isNaN(parseTimestamp('')));
  assert.ok(Number.isNaN(parseTimestamp('not a date')));
  assert.ok(Number.isNaN(parseTimestamp(null)));
});

test('normalizeVote: snake_case / camelCase aliases and string booleans', () => {
  const a = normalizeVote({
    entry_id: 'e1',
    ts: '2026-12-22T12:10:05+09:00',
    voter_key: 'v1',
    view_delta_s: '2',
    clicked_before: 'true',
    fp_hash: 'fp-abc',
    ua_class: 'mobile_safari',
  });
  assert.equal(a.ok, true);
  assert.deepEqual(a.vote, {
    entryId: 'e1',
    ts: Date.parse('2026-12-22T03:10:05Z'),
    voterId: 'v1',
    viewDeltaS: 2,
    clickedBefore: true,
    fingerprint: 'fp-abc',
    uaClass: 'mobile_safari',
  });

  const b = normalizeVote({ entryId: 'e2', timestamp: 1_800_000_000, viewDeltaS: -4, clickedBefore: '0' });
  assert.equal(b.ok, true);
  assert.equal(b.vote.viewDeltaS, null, 'negative view delta is treated as missing');
  assert.equal(b.vote.clickedBefore, false);
  assert.equal(b.vote.fingerprint, null);

  assert.equal(normalizeVote({ ts: 1 }).ok, false);
  assert.equal(normalizeVote({ entryId: 'e1', ts: 'nope' }).reason, 'invalid ts');
  assert.equal(normalizeVote(null).ok, false);
});

/* ───────────── regularity ───────────── */

test('computeRegularity: steady 3 s cadence is regular (CV 0, entropy 0)', () => {
  const times = Array.from({ length: 10 }, (_, i) => T0 + i * 3000);
  const r = computeRegularity(times);
  assert.equal(r.gaps, 9);
  assert.equal(r.activeGaps, 9);
  assert.equal(r.pauses, 0);
  assert.equal(r.cv, 0);
  assert.equal(r.entropyBits, 0);
  assert.equal(r.normalizedEntropy, 0);
  assert.equal(r.verdict, 'regular');
  assert.equal(r.regular, true);
});

test('computeRegularity: same-second flood is regular by cadence (CV 0)', () => {
  const times = Array.from({ length: 8 }, () => T0);
  const r = computeRegularity(times);
  assert.equal(r.cv, 0);
  assert.equal(r.regular, true);
  assert.deepEqual(r.bins, { '<1s': 7 });
});

test('computeRegularity: clumped, irregular gaps are not regular', () => {
  // same-second clumps separated by long pauses (like a link pasted into a group chat)
  const offsetsS = [0, 0, 0, 1, 1, 30, 30, 31, 75, 76, 76, 120];
  const times = offsetsS.map((s) => T0 + s * 1000);
  const r = computeRegularity(times);
  assert.equal(r.verdict, 'irregular');
  assert.equal(r.regular, false);
  assert.ok(r.cv > 0.55, `expected high CV, got ${r.cv}`);
});

test('computeRegularity: a pause is counted but left out of the cadence stats', () => {
  // 8 gaps of 3 s + one 120 s pause → still a regular 3 s cadence
  const gaps = [3, 3, 3, 3, 3, 3, 3, 3, 120];
  let t = T0;
  const times = [t];
  for (const g of gaps) {
    t += g * 1000;
    times.push(t);
  }
  const r = computeRegularity(times);
  assert.equal(r.gaps, 9);
  assert.equal(r.pauses, 1);
  assert.equal(r.activeGaps, 8);
  assert.equal(r.cv, 0);
  assert.equal(r.verdict, 'regular');
});

test('computeRegularity: too few gaps is insufficient_gaps, never regular', () => {
  const times = [T0, T0 + 5000, T0 + 10_000];
  const r = computeRegularity(times);
  assert.equal(r.verdict, 'insufficient_gaps');
  assert.equal(r.regular, false);
  assert.equal(r.gaps, 2);
  const one = computeRegularity([T0]);
  assert.equal(one.verdict, 'insufficient_gaps');
  assert.equal(one.cv, null);
});

test('computeRegularity: custom thresholds are honoured', () => {
  const times = Array.from({ length: 10 }, (_, i) => T0 + i * 3000);
  assert.equal(computeRegularity(times, { maxCv: 0.0001 }).regular, true);
  assert.equal(computeRegularity(times, { minGaps: 20 }).verdict, 'insufficient_gaps');
  const jittered = times.map((t, i) => t + (i % 2) * 800);
  const strict = computeRegularity(jittered, { maxCv: 0.1 });
  assert.equal(strict.regular, false);
});

/* ───────────── demo dataset ───────────── */

test('demo: 14 entries, 599 synthetic votes, nothing skipped', () => {
  assert.equal(DEMO_REPORT.schemaVersion, SCHEMA_VERSION);
  assert.equal(DEMO_REPORT.summary.entries, 14);
  assert.equal(DEMO_REPORT.summary.votes, 599);
  assert.equal(DEMO_REPORT.summary.skipped, 0);
  assert.deepEqual(DEMO_REPORT.warnings, []);
  assert.equal(DEMO_REPORT.summary.burst, 2);
  assert.equal(DEMO_REPORT.summary.warn, 1);
  assert.equal(DEMO_REPORT.summary.ok, 11);
  assert.equal(DEMO_REPORT.generatedAt, '2026-12-26T00:00:00.000Z');
});

test('demo: the 10-minute 70-vote spike is classified burst', () => {
  const e = BY_ID['demo-entry-main-burst'];
  assert.equal(e.severity, 'burst');
  assert.equal(e.totalVotes, 117);
  assert.equal(e.peak.windowCount, 70);
  assert.equal(e.peak.bucketCount, 70);
  assert.equal(e.peak.bucketStart, '2026-12-22T03:10:00.000Z'); // 12:10 KST
  assert.equal(e.peak.windowEnd, '2026-12-22T03:19:55.000Z'); // 12:19:55 KST
  assert.equal(e.peak.windowShare, 0.598);
  assert.equal(e.ratio, 23.33);
  assert.equal(e.baseline.source, 'peers');
  assert.equal(e.baseline.count, 3);
  assert.equal(e.baseline.peerEntries, 13);
  assert.equal(e.regularity.verdict, 'regular');
  assert.equal(e.regularity.pauses, 2);
  assert.equal(e.regularity.cv, 0.474);
  assert.ok(e.regularity.normalizedEntropy <= 0.8);
  assert.deepEqual(e.reasons, ['burst_ratio_vs_baseline', 'regular_cadence']);
});

test('demo: the short burst (16 votes every 3 s) is classified burst', () => {
  const e = BY_ID['demo-entry-short-burst'];
  assert.equal(e.severity, 'burst');
  assert.equal(e.peak.windowCount, 16);
  assert.equal(e.ratio, 5.33);
  assert.equal(e.regularity.cv, 0);
  assert.equal(e.regularity.entropyBits, 0);
  assert.equal(e.regularity.verdict, 'regular');
  assert.equal(e.peak.windowStart, '2026-12-21T11:00:00.000Z'); // 20:00:00 KST
  assert.equal(e.peak.windowEnd, '2026-12-21T11:00:45.000Z'); // 20:00:45 KST
});

test('demo: the irregular 10-vote elevation is warn, not burst', () => {
  const e = BY_ID['demo-entry-elevated'];
  assert.equal(e.severity, 'warn');
  assert.equal(e.peak.windowCount, 10);
  assert.equal(e.ratio, 3.33);
  assert.equal(e.regularity.regular, false);
  assert.deepEqual(e.reasons, ['elevated_ratio_vs_baseline']);
});

test('demo: all 11 normal entries are ok and stay below the warn ratio', () => {
  const normals = DEMO_REPORT.entries.filter((e) => !['demo-entry-main-burst', 'demo-entry-short-burst', 'demo-entry-elevated'].includes(e.entryId));
  assert.equal(normals.length, 11);
  for (const e of normals) {
    assert.equal(e.severity, 'ok', e.entryId);
    assert.ok(e.ratio < 2.5, `${e.entryId} ratio ${e.ratio}`);
    assert.ok(e.peak.windowCount <= 6, e.entryId);
  }
  // the busiest normal entry is demo-entry-c / demo-entry-d at 6 votes
  assert.equal(BY_ID['demo-entry-c'].peak.windowCount, 6);
  assert.equal(BY_ID['demo-entry-d'].peak.windowCount, 6);
  assert.equal(BY_ID['demo-entry-c'].baseline.peerMaxMaxWindow, 70);
});

test('demo: entries are sorted burst → warn → ok, busiest window first', () => {
  assert.deepEqual(
    DEMO_REPORT.entries.slice(0, 3).map((e) => [e.entryId, e.severity]),
    [
      ['demo-entry-main-burst', 'burst'],
      ['demo-entry-short-burst', 'burst'],
      ['demo-entry-elevated', 'warn'],
    ]
  );
  const ranks = { ok: 0, warn: 1, burst: 2 };
  for (let i = 1; i < DEMO_REPORT.entries.length; i++) {
    assert.ok(ranks[DEMO_REPORT.entries[i - 1].severity] >= ranks[DEMO_REPORT.entries[i].severity]);
  }
});

test('demo: behaviour signals summarise the optional columns per entry', () => {
  const main = BY_ID['demo-entry-main-burst'].signals;
  assert.equal(main.viewDelta.provided, 117);
  assert.equal(main.viewDelta.fastCount, 96); // 81 of 89 in window 2 + 15 of 22 in window 1
  assert.equal(main.clickedBefore.provided, 117);
  assert.equal(main.clickedBefore.trueCount, 2);
  assert.equal(main.fingerprints.provided, 117);
  assert.equal(main.fingerprints.multiVoter, 0);
  assert.equal(main.uaClass.provided, 117);
  assert.equal(main.uaClass.headlessOrBot, 0);

  const c = BY_ID['demo-entry-c'].signals;
  assert.ok(c.fingerprints.multiVoter >= 1, 'demo-entry-c has reused fingerprints from different voters');
});

test('demo: peak window counts are consistent with the sliding-window rule', () => {
  // recompute from the raw rows for the main burst entry
  const ts = DEMO.filter((r) => r.entry_id === 'demo-entry-main-burst')
    .map((r) => parseTimestamp(r.ts))
    .sort((a, b) => a - b);
  let left = 0;
  let best = 0;
  for (let right = 0; right < ts.length; right++) {
    while (ts[right] - ts[left] >= 600_000) left++;
    best = Math.max(best, right - left + 1);
  }
  assert.equal(best, 70);
  // bucket 12:10 KST holds exactly 70
  const bucketStart = Date.parse('2026-12-22T12:10:00+09:00');
  const inBucket = ts.filter((t) => t >= bucketStart && t < bucketStart + 600_000).length;
  assert.equal(inBucket, 70);
});

/* ───────────── behaviour with inline synthetic data ───────────── */

test('normal traffic across peers stays ok', () => {
  const votes = [];
  // 4 entries, 30 votes each, 8 hours apart (deterministic irregular spacing)
  for (let p = 0; p < 4; p++) {
    for (let i = 0; i < 30; i++) {
      votes.push(vote(`normal-${p}`, T0 + p * 60_000 + i * 8 * 3600_000 + ((i * 7919) % 1800) * 1000));
    }
  }
  const report = analyzeVotes(votes);
  assert.equal(report.summary.entries, 4);
  assert.equal(report.summary.ok, 4);
  assert.equal(report.summary.burst, 0);
  assert.equal(report.summary.warn, 0);
});

test('a 20-vote burst against quiet peers is burst; the threshold gates it', () => {
  const votes = [...quietPeers(3), ...cadence('target', T0 + 10 * 86_400_000, 20, 5).map((v) => ({ ...v, viewDeltaS: 1, clickedBefore: false }))];
  const report = analyzeVotes(votes);
  const target = report.entries.find((e) => e.entryId === 'target');
  assert.equal(target.severity, 'burst');
  assert.equal(target.peak.windowCount, 20);
  assert.equal(target.baseline.source, 'peers');
  assert.equal(target.baseline.count, 3); // peers peak at 3 each
  assert.equal(target.ratio, 6.67);
  assert.equal(target.regularity.regular, true);
  assert.equal(target.signals.viewDelta.fastShare, 1);

  const strict = analyzeVotes(votes, { minWindowVotes: 21 });
  const t2 = strict.entries.find((e) => e.entryId === 'target');
  assert.equal(t2.severity, 'ok');
  assert.ok(t2.reasons.includes('window_below_min_votes'));
});

test('burst ratio alone is not enough when the cadence is irregular (unless disabled)', () => {
  // 14 votes in 6 minutes with clumped, irregular gaps = 6.4x the 3-vote peer peak
  const offsetsS = [0, 0, 1, 1, 20, 21, 60, 62, 62, 63, 150, 151, 240, 241];
  const votes = [...quietPeers(3), ...offsetsS.map((s) => vote('clumpy', T0 + 10 * 86_400_000 + s * 1000))];
  const report = analyzeVotes(votes);
  const e = report.entries.find((x) => x.entryId === 'clumpy');
  assert.equal(e.peak.windowCount, 14);
  assert.ok(e.ratio >= 4);
  assert.equal(e.regularity.regular, false);
  assert.equal(e.severity, 'warn');
  assert.deepEqual(e.reasons, ['burst_ratio_without_regular_cadence']);

  const relaxed = analyzeVotes(votes, { requireRegularityForBurst: false });
  const e2 = relaxed.entries.find((x) => x.entryId === 'clumpy');
  assert.equal(e2.severity, 'burst');
  assert.deepEqual(e2.reasons, ['burst_ratio_vs_baseline', 'regularity_not_required']);
});

test('fixed baselineCount overrides the peer median', () => {
  const report = analyzeVotes(DEMO, { baselineCount: 6 });
  const main = report.entries.find((e) => e.entryId === 'demo-entry-main-burst');
  assert.equal(main.baseline.source, 'fixed');
  assert.equal(main.baseline.count, 6);
  assert.equal(main.ratio, 11.67); // 70 / 6
  assert.equal(main.severity, 'burst');
  const short = report.entries.find((e) => e.entryId === 'demo-entry-short-burst');
  assert.equal(short.ratio, 2.67); // 16 / 6 → warn (below burst ratio 4)
  assert.equal(short.severity, 'warn');
  const elevated = report.entries.find((e) => e.entryId === 'demo-entry-elevated');
  assert.equal(elevated.severity, 'ok'); // 10 / 6 = 1.67
});

test('minShareOfEntryVotes gates the severity when set', () => {
  const report = analyzeVotes(DEMO, { minShareOfEntryVotes: 0.7 });
  const main = report.entries.find((e) => e.entryId === 'demo-entry-main-burst');
  assert.equal(main.peak.windowShare, 0.598);
  assert.equal(main.severity, 'ok');
  assert.ok(main.reasons.includes('share_below_minimum'));

  const short = report.entries.find((e) => e.entryId === 'demo-entry-short-burst');
  assert.equal(short.peak.windowShare, 0.667);
  assert.equal(short.severity, 'ok'); // 66.7 % < 70 % share gate
  assert.ok(short.reasons.includes('share_below_minimum'));
});

test('single-entry log falls back to a self-rate baseline', () => {
  // 11 organic votes over 3 days, then a 12-vote burst in 55 s → 23 votes, self-rate = 23 / 432 windows < 1 → floored at 1
  const organic = Array.from({ length: 11 }, (_, i) => vote('solo', T0 + i * 6 * 3600_000));
  const burst = cadence('solo', T0 + 3 * 86_400_000, 12, 5);
  const report = analyzeVotes([...organic, ...burst]);
  const e = report.entries[0];
  assert.equal(e.baseline.source, 'self-rate');
  assert.equal(e.baseline.count, 1);
  assert.equal(e.peak.windowCount, 12);
  assert.equal(e.ratio, 12);
  assert.equal(e.severity, 'burst');
});

test('invalid rows are skipped and reported, valid rows still analysed', () => {
  const votes = [
    vote('e1', T0),
    { entryId: 'e1' },
    { entryId: '', ts: T0 },
    vote('e1', T0 + 3000),
    'not-an-object',
    { entryId: 'e1', ts: 'not-a-date' },
  ];
  const report = analyzeVotes(votes);
  assert.equal(report.summary.skipped, 4);
  assert.equal(report.summary.votes, 2);
  assert.equal(report.warnings.length, 4);
  assert.deepEqual(report.warnings, [
    'row 2: invalid ts',
    'row 3: missing entryId',
    'row 5: row is not an object',
    'row 6: invalid ts',
  ]);
});

test('signals: multi-voter fingerprints, headless UA and fast views', () => {
  const votes = [
    vote('s1', T0, { voterId: 'a', fingerprint: 'fp-1', viewDeltaS: 1, clickedBefore: false, uaClass: 'headless_or_bot' }),
    vote('s1', T0 + 60_000, { voterId: 'b', fingerprint: 'fp-1', viewDeltaS: 10, clickedBefore: true, uaClass: 'mobile_safari' }),
    vote('s1', T0 + 120_000, { voterId: 'c', fingerprint: 'fp-2', viewDeltaS: 2, clickedBefore: false, uaClass: 'mobile_safari' }),
    vote('s1', T0 + 180_000, { voterId: 'c', fingerprint: 'fp-2' }),
  ];
  const e = analyzeVotes(votes, { minWindowVotes: 20 }).entries[0];
  assert.deepEqual(e.signals.fingerprints, { provided: 4, distinct: 2, repeated: 2, multiVoter: 1 });
  assert.equal(e.signals.uaClass.provided, 3);
  assert.equal(e.signals.uaClass.headlessOrBot, 1);
  assert.equal(e.signals.viewDelta.provided, 3);
  assert.equal(e.signals.viewDelta.fastCount, 2);
  assert.equal(e.signals.clickedBefore.provided, 3);
  assert.equal(e.signals.clickedBefore.trueCount, 1);
});

test('analyzeVotes does not mutate its input and is deterministic apart from generatedAt', () => {
  const copy = DEMO.map((r) => ({ ...r }));
  const frozen = Object.freeze(DEMO.map((r) => Object.freeze({ ...r })));
  const a = analyzeVotes(frozen, { now: 0 });
  const b = analyzeVotes(frozen, { now: 0 });
  assert.deepEqual(a, b);
  assert.deepEqual([...frozen].map((r) => ({ ...r })), copy);
  assert.throws(() => analyzeVotes('nope'), TypeError);
  assert.equal(analyzeVotes([]).summary.entries, 0);
});

test('the demo CSV is synthetic: no e-mails, IPs or live-looking identifiers', () => {
  const header = DEMO_CSV.split(/\r?\n/)[0].split(',');
  assert.deepEqual(header, ['entry_id', 'ts', 'voter_id', 'view_delta_s', 'clicked_before', 'fingerprint', 'ua_class']);
  assert.equal(DEMO.length, 599);
  assert.doesNotMatch(DEMO_CSV, /@/);
  assert.doesNotMatch(DEMO_CSV, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  assert.doesNotMatch(DEMO_CSV, /https?:\/\//);
  for (const r of DEMO) {
    assert.match(r.entry_id, /^demo-entry-[a-z-]+$/);
    assert.match(r.voter_id, /^v-[a-z0-9-]+$/);
    assert.match(r.fingerprint, /^fp-[0-9a-f]{8}$/);
    assert.ok(parseTimestamp(r.ts) > Date.parse('2026-12-01T00:00:00Z'));
  }
});
