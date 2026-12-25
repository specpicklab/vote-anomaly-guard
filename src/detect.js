/**
 * vote-anomaly-guard — zero-dependency voting burst anomaly detector.
 *
 * A flag, not a ban. Feed it an anonymised vote log (one row per vote) and it
 * reports, per entry:
 *
 *   1. sliding-window burst   — the busiest windowMinutes-long sliding window
 *                               (and the busiest fixed bucketMinutes bucket);
 *   2. burst ratio            — that peak count divided by a baseline
 *                               (median peak of peer entries that have at least
 *                               minEntryVotes votes, or a fixed baseline);
 *   3. minimum vote threshold — minWindowVotes must be met before anything is
 *                               flagged, to keep small-sample noise quiet;
 *   4. interval regularity    — coefficient of variation and normalised
 *                               Shannon entropy of the gaps between consecutive
 *                               votes in the peak window (gaps longer than
 *                               pauseSeconds count as pauses, not cadence);
 *   5. severity               — 'ok' | 'warn' | 'burst'.
 *
 * Design notes
 *   · Zero dependencies, pure ESM, works in Node 18+ (also bundles cleanly
 *     into a Cloudflare Worker / edge function).
 *   · No IP addresses, e-mails, raw User-Agent strings or cookies are needed or
 *     produced. `voterId` and `fingerprint` are optional caller-supplied
 *     pseudonyms (e.g. a browser token and a one-way digest).
 *   · Input is never mutated. A flag is for human review or an aggregation
 *     choice — it is not a verdict on a person.
 *
 * Inspired by a real incident documented in a public technical note:
 * "When One 10-Minute Bucket Holds 70 Votes" — https://doi.org/10.5281/zenodo.25527930
 */

export const SCHEMA_VERSION = '1.0';

export const SEVERITIES = Object.freeze(['ok', 'warn', 'burst']);

export const DEFAULT_CONFIG = Object.freeze({
  /** sliding window length, minutes */
  windowMinutes: 10,
  /** fixed bucket length for the bucket view, minutes */
  bucketMinutes: 10,
  /** minimum votes inside one window before an entry can be flagged at all */
  minWindowVotes: 10,
  /** entries with fewer total votes are left out of the peer baseline */
  minEntryVotes: 5,
  /** ratio (peak window votes / baseline) at which an entry becomes 'warn' */
  warnRatio: 2.5,
  /** ratio at which an entry becomes 'burst' (given min votes + cadence) */
  burstRatio: 4,
  /** optional extra gate 0..1: peak window must hold this share of the entry's votes (0 = off) */
  minShareOfEntryVotes: 0,
  /** fixed baseline votes-per-window override; null = compute from peers */
  baselineCount: null,
  /** when true, 'burst' needs a regular cadence; set false to flag on ratio alone */
  requireRegularityForBurst: true,
  /** view_delta_s below this is counted as a fast view→vote signal */
  fastViewSeconds: 3,
  /** interval regularity thresholds */
  regularity: Object.freeze({
    minGaps: 6,
    maxCv: 0.55,
    maxNormalizedEntropy: 0.8,
    /** gaps longer than this count as pauses and are left out of the cadence statistics */
    pauseSeconds: 30,
  }),
});

const CONFIG_KEYS = new Set(Object.keys(DEFAULT_CONFIG));
const REGULARITY_KEYS = new Set(Object.keys(DEFAULT_CONFIG.regularity));

/** Gap histogram edges in seconds (Fibonacci-like log spacing); the last bin is open. */
const GAP_BIN_EDGES = Object.freeze([1, 2, 3, 5, 8, 13, 21, 34, 55]);
const GAP_BIN_LABELS = Object.freeze(['<1s', '1-2s', '2-3s', '3-5s', '5-8s', '8-13s', '13-21s', '21-34s', '34-55s', '55s+']);
const MAX_ENTROPY_BITS = Math.log2(GAP_BIN_LABELS.length);

/* ───────────────────────────── helpers ───────────────────────────── */

function round(x, digits) {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}
const r2 = (x) => round(x, 2);
const r3 = (x) => round(x, 3);

function median(sortedValues) {
  const n = sortedValues.length;
  if (n === 0) return null;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sortedValues[mid] : (sortedValues[mid - 1] + sortedValues[mid]) / 2;
}

function firstDefined(...values) {
  for (const v of values) if (v !== undefined && v !== null) return v;
  return undefined;
}

function toNullableString(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

function toNullableNumber(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function toNullableBool(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 1 ? true : v === 0 ? false : null;
  const s = String(v).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(s)) return false;
  return null;
}

function readNumber(value, fallback, name, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`config.${name} must be a finite number`);
  }
  if (integer && !Number.isInteger(value)) throw new RangeError(`config.${name} must be an integer`);
  if (value < min || value > max) throw new RangeError(`config.${name} must be within [${min}, ${max}]`);
  return value;
}

/* ───────────────────────────── config ───────────────────────────── */

/**
 * Merge and validate configuration. Throws TypeError / RangeError on bad input.
 * @param {object} [overrides]
 * @returns {object} fully resolved config
 */
export function resolveConfig(overrides = {}) {
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError('config must be a plain object');
  }
  for (const key of Object.keys(overrides)) {
    if (!CONFIG_KEYS.has(key)) throw new TypeError(`unknown config option: ${key}`);
  }
  if (overrides.regularity !== undefined) {
    if (overrides.regularity === null || typeof overrides.regularity !== 'object' || Array.isArray(overrides.regularity)) {
      throw new TypeError('config.regularity must be a plain object');
    }
    for (const key of Object.keys(overrides.regularity)) {
      if (!REGULARITY_KEYS.has(key)) throw new TypeError(`unknown config option: regularity.${key}`);
    }
  }

  const reg = { ...DEFAULT_CONFIG.regularity, ...(overrides.regularity ?? {}) };
  const config = {
    windowMinutes: readNumber(overrides.windowMinutes, DEFAULT_CONFIG.windowMinutes, 'windowMinutes', { min: Number.MIN_VALUE }),
    bucketMinutes: readNumber(overrides.bucketMinutes, DEFAULT_CONFIG.bucketMinutes, 'bucketMinutes', { min: Number.MIN_VALUE }),
    minWindowVotes: readNumber(overrides.minWindowVotes, DEFAULT_CONFIG.minWindowVotes, 'minWindowVotes', { min: 1, integer: true }),
    minEntryVotes: readNumber(overrides.minEntryVotes, DEFAULT_CONFIG.minEntryVotes, 'minEntryVotes', { min: 1, integer: true }),
    warnRatio: readNumber(overrides.warnRatio, DEFAULT_CONFIG.warnRatio, 'warnRatio', { min: 1 }),
    burstRatio: readNumber(overrides.burstRatio, DEFAULT_CONFIG.burstRatio, 'burstRatio', { min: 1 }),
    minShareOfEntryVotes: readNumber(overrides.minShareOfEntryVotes, DEFAULT_CONFIG.minShareOfEntryVotes, 'minShareOfEntryVotes', { min: 0, max: 1 }),
    baselineCount:
      overrides.baselineCount === undefined || overrides.baselineCount === null
        ? null
        : readNumber(overrides.baselineCount, null, 'baselineCount', { min: Number.MIN_VALUE }),
    requireRegularityForBurst:
      overrides.requireRegularityForBurst === undefined
        ? DEFAULT_CONFIG.requireRegularityForBurst
        : Boolean(overrides.requireRegularityForBurst),
    fastViewSeconds: readNumber(overrides.fastViewSeconds, DEFAULT_CONFIG.fastViewSeconds, 'fastViewSeconds', { min: 0 }),
    regularity: {
      minGaps: readNumber(reg.minGaps, DEFAULT_CONFIG.regularity.minGaps, 'regularity.minGaps', { min: 1, integer: true }),
      maxCv: readNumber(reg.maxCv, DEFAULT_CONFIG.regularity.maxCv, 'regularity.maxCv', { min: Number.MIN_VALUE }),
      maxNormalizedEntropy: readNumber(
        reg.maxNormalizedEntropy,
        DEFAULT_CONFIG.regularity.maxNormalizedEntropy,
        'regularity.maxNormalizedEntropy',
        { min: Number.MIN_VALUE, max: 1 }
      ),
      pauseSeconds: readNumber(reg.pauseSeconds, DEFAULT_CONFIG.regularity.pauseSeconds, 'regularity.pauseSeconds', {
        min: Number.MIN_VALUE,
      }),
    },
  };
  if (config.burstRatio < config.warnRatio) throw new RangeError('config.burstRatio must be >= config.warnRatio');
  return config;
}

/* ───────────────────────────── parsing ───────────────────────────── */

/**
 * Parse a timestamp into epoch milliseconds.
 * Accepts Date, epoch seconds (abs < 1e11), epoch milliseconds, or a date
 * string parseable by Date.parse (prefer ISO 8601 with an explicit offset,
 * e.g. "2026-12-22T12:10:05+09:00"). Returns NaN when invalid.
 */
export function parseTimestamp(value) {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : NaN;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return NaN;
    return Math.abs(value) < 1e11 ? Math.round(value * 1000) : value;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return NaN;
    if (/^-?\d+(\.\d+)?$/.test(s)) return parseTimestamp(Number(s));
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : NaN;
  }
  return NaN;
}

/**
 * Normalise one raw vote record of any accepted shape into one canonical object.
 * Field aliases (snake_case / camelCase) are both accepted.
 *
 * Canonical vote: { entryId, ts (epoch ms), voterId, viewDeltaS, clickedBefore, fingerprint, uaClass }
 * `voterId`, `fingerprint` and `uaClass` are optional pseudonyms — never raw IPs or UA strings.
 */
export function normalizeVote(raw, index = 0) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, index, reason: 'row is not an object' };
  }
  const entryId = toNullableString(firstDefined(raw.entryId, raw.entry_id, raw.boothId, raw.booth_id));
  if (!entryId) return { ok: false, index, reason: 'missing entryId' };

  const ts = parseTimestamp(firstDefined(raw.ts, raw.timestamp, raw.time, raw.createdAt, raw.created_at));
  if (!Number.isFinite(ts)) return { ok: false, index, reason: 'invalid ts' };

  let viewDeltaS = toNullableNumber(firstDefined(raw.viewDeltaS, raw.view_delta_s, raw.viewDeltaSeconds));
  if (viewDeltaS !== null && viewDeltaS < 0) viewDeltaS = null;

  const vote = {
    entryId,
    ts,
    voterId: toNullableString(firstDefined(raw.voterId, raw.voter_id, raw.voterKey, raw.voter_key)),
    viewDeltaS,
    clickedBefore: toNullableBool(firstDefined(raw.clickedBefore, raw.clicked_before)),
    fingerprint: toNullableString(firstDefined(raw.fingerprint, raw.fp, raw.fpHash, raw.fp_hash)),
    uaClass: toNullableString(firstDefined(raw.uaClass, raw.ua_class)),
  };
  return { ok: true, vote };
}

/* ─────────────────────── regularity of intervals ─────────────────────── */

/**
 * Interval regularity of a sorted list of vote timestamps.
 *
 * A gap longer than pauseSeconds is a "pause" (a cadence can pause — the real
 * incident had a 0-vote minute in the middle). Pauses are counted but left out
 * of the cadence statistics, which are computed over the active gaps only.
 *
 *   gaps                — total consecutive gaps (n − 1)
 *   pauses              — gaps longer than pauseSeconds
 *   activeGaps          — the gaps the cadence statistics are computed over
 *   cv                  — sd / mean of active gaps in seconds (lower = steadier)
 *   entropyBits         — Shannon entropy of the active-gap histogram (10 log-spaced bins)
 *   normalizedEntropy   — entropyBits / log2(10), in [0, 1] (lower = concentrated)
 *   regular             — activeGaps >= minGaps && cv <= maxCv && normalizedEntropy <= maxNormalizedEntropy
 *
 * @param {number[]} timestampsMs epoch ms (any order; sorted internally)
 * @param {object} [options] regularity thresholds (flat, or full config with `.regularity`)
 */
export function computeRegularity(timestampsMs, options = {}) {
  const src = options && typeof options.regularity === 'object' && options.regularity !== null ? options.regularity : options || {};
  const minGaps = Number.isFinite(src.minGaps) ? src.minGaps : DEFAULT_CONFIG.regularity.minGaps;
  const maxCv = Number.isFinite(src.maxCv) ? src.maxCv : DEFAULT_CONFIG.regularity.maxCv;
  const maxNormalizedEntropy = Number.isFinite(src.maxNormalizedEntropy)
    ? src.maxNormalizedEntropy
    : DEFAULT_CONFIG.regularity.maxNormalizedEntropy;
  const pauseSeconds = Number.isFinite(src.pauseSeconds) ? src.pauseSeconds : DEFAULT_CONFIG.regularity.pauseSeconds;
  const thresholds = { minGaps, maxCv, maxNormalizedEntropy, pauseSeconds };

  const sorted = [...timestampsMs].filter((t) => Number.isFinite(t)).sort((a, b) => a - b);
  const allGapsS = [];
  for (let i = 1; i < sorted.length; i++) allGapsS.push((sorted[i] - sorted[i - 1]) / 1000);
  const gaps = allGapsS.length;
  const activeGapsS = allGapsS.filter((g) => g <= pauseSeconds);
  const pauses = gaps - activeGapsS.length;
  const activeGaps = activeGapsS.length;

  if (activeGaps === 0) {
    return {
      gaps,
      pauses,
      activeGaps: 0,
      meanGapS: null,
      sdGapS: null,
      cv: null,
      entropyBits: null,
      normalizedEntropy: null,
      bins: {},
      verdict: 'insufficient_gaps',
      regular: false,
      thresholds,
    };
  }

  const mean = activeGapsS.reduce((a, b) => a + b, 0) / activeGaps;
  const variance = activeGapsS.reduce((a, g) => a + (g - mean) ** 2, 0) / activeGaps;
  const sd = Math.sqrt(variance);
  const cv = mean > 0 ? sd / mean : 0; // all gaps 0 s → sd 0 → cv 0 (same-instant flood)

  const counts = new Array(GAP_BIN_LABELS.length).fill(0);
  for (const g of activeGapsS) {
    let bi = GAP_BIN_EDGES.findIndex((edge) => g < edge);
    if (bi === -1) bi = GAP_BIN_LABELS.length - 1;
    counts[bi] += 1;
  }
  let entropyBits = 0;
  const bins = {};
  for (let i = 0; i < counts.length; i++) {
    if (counts[i] === 0) continue;
    const p = counts[i] / activeGaps;
    entropyBits -= p * Math.log2(p);
    bins[GAP_BIN_LABELS[i]] = counts[i];
  }
  const normalizedEntropy = MAX_ENTROPY_BITS > 0 ? entropyBits / MAX_ENTROPY_BITS : 0;
  const enoughGaps = activeGaps >= minGaps;
  const regular = enoughGaps && cv <= maxCv && normalizedEntropy <= maxNormalizedEntropy;
  const verdict = !enoughGaps ? 'insufficient_gaps' : regular ? 'regular' : 'irregular';

  return {
    gaps,
    pauses,
    activeGaps,
    meanGapS: r3(mean),
    sdGapS: r3(sd),
    cv: r3(cv),
    entropyBits: r3(entropyBits),
    normalizedEntropy: r3(normalizedEntropy),
    bins,
    verdict,
    regular,
    thresholds,
  };
}

/* ─────────────────────────── peak finders ─────────────────────────── */

/** Densest sliding window of windowMs over sorted timestamps: (end − windowMs, end]. */
function findPeakWindow(sortedTimes, windowMs) {
  let left = 0;
  let best = { startIdx: 0, endIdx: 0, count: 0 };
  for (let right = 0; right < sortedTimes.length; right++) {
    while (sortedTimes[right] - sortedTimes[left] >= windowMs) left++;
    const count = right - left + 1;
    if (count > best.count) best = { startIdx: left, endIdx: right, count };
  }
  return best;
}

/** Busiest fixed bucket of bucketMs. Ties resolve to the earliest bucket. */
function findPeakBucket(sortedTimes, bucketMs) {
  let best = { bucketStart: 0, count: 0 };
  let i = 0;
  while (i < sortedTimes.length) {
    const start = Math.floor(sortedTimes[i] / bucketMs) * bucketMs;
    let j = i;
    while (j < sortedTimes.length && Math.floor(sortedTimes[j] / bucketMs) * bucketMs === start) j++;
    const count = j - i;
    if (count > best.count) best = { bucketStart: start, count };
    i = j;
  }
  return best;
}

/* ─────────────────────── optional behaviour signals ─────────────────────── */

function buildSignals(votes, config) {
  let viewProvided = 0;
  let fastCount = 0;
  let clickProvided = 0;
  let clickTrue = 0;
  let fpProvided = 0;
  let uaProvided = 0;
  let headlessOrBot = 0;
  const byFingerprint = new Map(); // fingerprint → { votes, voters:Set }

  for (const v of votes) {
    if (v.viewDeltaS !== null) {
      viewProvided++;
      if (v.viewDeltaS < config.fastViewSeconds) fastCount++;
    }
    if (v.clickedBefore !== null) {
      clickProvided++;
      if (v.clickedBefore) clickTrue++;
    }
    if (v.uaClass !== null) {
      uaProvided++;
      if (v.uaClass === 'headless_or_bot') headlessOrBot++;
    }
    if (v.fingerprint !== null) {
      fpProvided++;
      let rec = byFingerprint.get(v.fingerprint);
      if (!rec) {
        rec = { votes: 0, voters: new Set() };
        byFingerprint.set(v.fingerprint, rec);
      }
      rec.votes++;
      if (v.voterId !== null) rec.voters.add(v.voterId);
    }
  }

  let repeatedFingerprints = 0;
  let multiVoterFingerprints = 0;
  for (const rec of byFingerprint.values()) {
    if (rec.votes > 1) repeatedFingerprints++;
    if (rec.voters.size > 1) multiVoterFingerprints++;
  }

  return {
    viewDelta: {
      provided: viewProvided,
      fastCount,
      fastShare: viewProvided ? r3(fastCount / viewProvided) : null,
    },
    clickedBefore: {
      provided: clickProvided,
      trueCount: clickTrue,
      trueShare: clickProvided ? r3(clickTrue / clickProvided) : null,
    },
    fingerprints: {
      provided: fpProvided,
      distinct: byFingerprint.size,
      repeated: repeatedFingerprints,
      multiVoter: multiVoterFingerprints,
    },
    uaClass: {
      provided: uaProvided,
      headlessOrBot,
      headlessOrBotShare: uaProvided ? r3(headlessOrBot / uaProvided) : null,
    },
  };
}

/* ───────────────────────────── analysis ───────────────────────────── */

/**
 * Analyse a vote log.
 *
 * @param {Array<object>} votes one record per vote; see normalizeVote() for accepted keys
 * @param {object} [options] config overrides (resolveConfig keys) + optional `now` (Date|string|number)
 * @returns {object} report
 */
export function analyzeVotes(votes, options = {}) {
  if (!Array.isArray(votes)) throw new TypeError('votes must be an array');
  const { now, ...overrides } = options ?? {};
  const config = resolveConfig(overrides);
  const windowMs = config.windowMinutes * 60_000;
  const bucketMs = config.bucketMinutes * 60_000;

  /* 1) normalise + group */
  const groups = new Map(); // entryId → canonical votes[]
  const warnings = [];
  let skipped = 0;
  votes.forEach((raw, i) => {
    const res = normalizeVote(raw, i);
    if (!res.ok) {
      skipped++;
      if (warnings.length < 25) warnings.push(`row ${i + 1}: ${res.reason}`);
      return;
    }
    let list = groups.get(res.vote.entryId);
    if (!list) {
      list = [];
      groups.set(res.vote.entryId, list);
    }
    list.push(res.vote);
  });
  if (skipped > warnings.length) warnings.push(`… and ${skipped - warnings.length} more skipped row(s)`);

  /* 2) per-entry peaks */
  const cores = [];
  for (const [entryId, list] of groups) {
    list.sort((a, b) => a.ts - b.ts);
    const times = list.map((v) => v.ts);
    cores.push({ entryId, list, times, peak: findPeakWindow(times, windowMs), bucket: findPeakBucket(times, bucketMs) });
  }
  const eligible = cores.filter((c) => c.times.length >= config.minEntryVotes);

  /* 3) per-entry scoring */
  const entries = cores.map((c) => {
    const totalVotes = c.times.length;
    const windowCount = c.peak.count;
    const windowShare = totalVotes ? windowCount / totalVotes : 0;
    const peakTimes = c.times.slice(c.peak.startIdx, c.peak.endIdx + 1);

    /* baseline */
    let baseline;
    if (config.baselineCount !== null) {
      baseline = {
        count: config.baselineCount,
        source: 'fixed',
        peerEntries: null,
        peerMedianMaxWindow: null,
        peerMaxMaxWindow: null,
      };
    } else {
      const peers = eligible.filter((p) => p.entryId !== c.entryId);
      if (peers.length > 0) {
        const values = peers.map((p) => p.peak.count).sort((a, b) => a - b);
        const peerMedian = median(values);
        baseline = {
          count: Math.max(1, peerMedian),
          source: 'peers',
          peerEntries: peers.length,
          peerMedianMaxWindow: peerMedian,
          peerMaxMaxWindow: values[values.length - 1],
        };
      } else {
        const spanMs = c.times[totalVotes - 1] - c.times[0];
        const windowsSpanned = Math.max(1, Math.ceil(spanMs / windowMs));
        baseline = {
          count: Math.max(1, r3(totalVotes / windowsSpanned)),
          source: 'self-rate',
          peerEntries: 0,
          peerMedianMaxWindow: null,
          peerMaxMaxWindow: null,
        };
      }
    }

    const ratio = windowCount / baseline.count;
    const regularity = computeRegularity(peakTimes, config.regularity);
    const signals = buildSignals(c.list, config);

    /* severity */
    const countMet = windowCount >= config.minWindowVotes;
    const shareMet = config.minShareOfEntryVotes <= 0 || windowShare >= config.minShareOfEntryVotes;
    const warnMet = ratio >= config.warnRatio;
    const burstMet = ratio >= config.burstRatio;
    const cadenceOk = config.requireRegularityForBurst ? regularity.regular : true;

    const reasons = [];
    let severity = 'ok';
    if (countMet && shareMet && burstMet && cadenceOk) {
      severity = 'burst';
      reasons.push('burst_ratio_vs_baseline');
      reasons.push(config.requireRegularityForBurst ? 'regular_cadence' : 'regularity_not_required');
    } else if (countMet && shareMet && (burstMet || warnMet)) {
      severity = 'warn';
      reasons.push(burstMet ? 'burst_ratio_without_regular_cadence' : 'elevated_ratio_vs_baseline');
    } else {
      if (!countMet) reasons.push('window_below_min_votes');
      if (!shareMet) reasons.push('share_below_minimum');
      if (countMet && shareMet && !warnMet) reasons.push('ratio_below_warn');
    }

    return {
      entryId: c.entryId,
      totalVotes,
      severity,
      reasons,
      peak: {
        windowStart: new Date(c.times[c.peak.startIdx]).toISOString(),
        windowEnd: new Date(c.times[c.peak.endIdx]).toISOString(),
        windowCount,
        windowShare: r3(windowShare),
        bucketStart: new Date(c.bucket.bucketStart).toISOString(),
        bucketCount: c.bucket.count,
      },
      baseline,
      ratio: r2(ratio),
      regularity,
      signals,
    };
  });

  /* 4) sort: most severe first, then busiest window, then id */
  const order = { ok: 0, warn: 1, burst: 2 };
  entries.sort(
    (a, b) =>
      order[b.severity] - order[a.severity] ||
      b.peak.windowCount - a.peak.windowCount ||
      a.entryId.localeCompare(b.entryId)
  );

  /* 5) summary */
  const summary = {
    entries: entries.length,
    votes: entries.reduce((s, e) => s + e.totalVotes, 0),
    skipped,
    burst: 0,
    warn: 0,
    ok: 0,
  };
  for (const e of entries) summary[e.severity]++;

  let generatedAt;
  if (now === undefined) generatedAt = new Date().toISOString();
  else {
    const t = parseTimestamp(now);
    if (!Number.isFinite(t)) throw new RangeError('options.now is not a valid timestamp');
    generatedAt = new Date(t).toISOString();
  }

  return {
    tool: 'vote-anomaly-guard',
    schemaVersion: SCHEMA_VERSION,
    generatedAt,
    config,
    summary,
    warnings,
    entries,
  };
}
