#!/usr/bin/env node
/**
 * vote-anomaly-guard CLI — read an anonymised vote log (CSV or JSON) and
 * report sliding-window burst anomalies per entry.
 *
 * Exit codes: 0 success · 1 runtime/input error · 2 --fail-on threshold met · 64 usage error
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeVotes } from '../src/detect.js';
import { parseCsv } from '../src/csv.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
const SEV_RANK = { ok: 0, warn: 1, burst: 2 };

const USAGE = `vote-anomaly-guard ${pkg.version} — voting burst anomaly detector (a flag, not a ban)

Usage:
  vote-anomaly-guard <votes.csv | votes.json | -> [options]

Input:
  CSV  with a header row. Recognised columns (snake_case or camelCase):
       entry_id, ts, voter_id, view_delta_s, clicked_before, fingerprint, ua_class
       (entry_id and ts are required; the rest are optional)
  JSON an array of vote objects, or { "votes": [ ... ] }
  -    read from stdin

Options:
  --window <minutes>        sliding window length (default 10)
  --bucket <minutes>        fixed bucket length for the bucket view (default 10)
  --min-window-votes <n>    minimum votes in one window before flagging (default 10)
  --min-entry-votes <n>     entries below this vote count are left out of the peer baseline (default 5)
  --warn-ratio <x>          peak / baseline ratio for 'warn' (default 2.5)
  --burst-ratio <x>         peak / baseline ratio for 'burst' (default 4)
  --min-share <0..1>        extra gate: peak window must hold this share of the entry's votes (default 0 = off)
  --baseline-count <n>      fixed baseline votes-per-window instead of the peer median
  --fast-view-seconds <s>   view_delta_s below this counts as a fast view→vote signal (default 3)
  --min-gaps <n>            minimum gaps inside the peak window to judge cadence (default 6)
  --max-cv <x>              max coefficient of variation for a 'regular' cadence (default 0.55)
  --max-entropy <x>         max normalised gap entropy (0..1) for a 'regular' cadence (default 0.8)
  --pause-seconds <s>       gaps longer than this count as pauses, not cadence (default 30)
  --no-regularity           let 'burst' trigger on ratio alone (skip the cadence requirement)
  --json                    print the full report as JSON
  --top <n>                 show only the n most severe entries in the table
  --tz-offset <minutes>     display timezone offset in minutes east of UTC (KST = 540; default 0)
  --fail-on <warn|burst>    exit 2 if any entry is at or above this severity (default: never)
  -h, --help                show this help
  -v, --version             show version

Examples:
  node bin/cli.js demo/sample_votes.csv --tz-offset 540
  node bin/cli.js demo/sample_votes.csv --json > report.json
  node bin/cli.js votes.csv --baseline-count 6 --fail-on burst
  cat votes.csv | node bin/cli.js - --window 10 --min-window-votes 10
`;

class UsageError extends Error {}

function usageFail(message) {
  throw new UsageError(message);
}

function parseNumberFlag(flag, raw) {
  const n = Number(raw);
  if (raw === undefined || raw === '' || !Number.isFinite(n)) usageFail(`${flag} expects a number, got: ${raw}`);
  return n;
}

function parseArgs(argv) {
  const opts = {
    config: {},
    json: false,
    top: null,
    failOn: null,
    tzOffset: 0,
    input: null,
    help: false,
    version: false,
  };
  const next = (flag, i) => {
    if (i >= argv.length) usageFail(`${flag} requires a value`);
    return argv[i];
  };
  const setReg = (key, value) => {
    opts.config.regularity = { ...(opts.config.regularity || {}), [key]: value };
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '-v':
      case '--version':
        opts.version = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--no-regularity':
        opts.config.requireRegularityForBurst = false;
        break;
      case '--window':
        opts.config.windowMinutes = parseNumberFlag(a, next(a, ++i));
        break;
      case '--bucket':
        opts.config.bucketMinutes = parseNumberFlag(a, next(a, ++i));
        break;
      case '--min-window-votes':
        opts.config.minWindowVotes = parseNumberFlag(a, next(a, ++i));
        break;
      case '--min-entry-votes':
        opts.config.minEntryVotes = parseNumberFlag(a, next(a, ++i));
        break;
      case '--warn-ratio':
        opts.config.warnRatio = parseNumberFlag(a, next(a, ++i));
        break;
      case '--burst-ratio':
        opts.config.burstRatio = parseNumberFlag(a, next(a, ++i));
        break;
      case '--min-share':
        opts.config.minShareOfEntryVotes = parseNumberFlag(a, next(a, ++i));
        break;
      case '--baseline-count':
        opts.config.baselineCount = parseNumberFlag(a, next(a, ++i));
        break;
      case '--fast-view-seconds':
        opts.config.fastViewSeconds = parseNumberFlag(a, next(a, ++i));
        break;
      case '--min-gaps':
        setReg('minGaps', parseNumberFlag(a, next(a, ++i)));
        break;
      case '--max-cv':
        setReg('maxCv', parseNumberFlag(a, next(a, ++i)));
        break;
      case '--max-entropy':
        setReg('maxNormalizedEntropy', parseNumberFlag(a, next(a, ++i)));
        break;
      case '--pause-seconds':
        setReg('pauseSeconds', parseNumberFlag(a, next(a, ++i)));
        break;
      case '--top': {
        const n = parseNumberFlag(a, next(a, ++i));
        if (!Number.isInteger(n) || n < 1) usageFail('--top expects a positive integer');
        opts.top = n;
        break;
      }
      case '--tz-offset':
        opts.tzOffset = parseNumberFlag(a, next(a, ++i));
        break;
      case '--fail-on': {
        const v = next(a, ++i);
        if (!['warn', 'burst'].includes(v)) usageFail(`--fail-on expects "warn" or "burst", got: ${v}`);
        opts.failOn = v;
        break;
      }
      default:
        if (a === '-') {
          if (opts.input !== null) usageFail('only one input allowed');
          opts.input = '-';
        } else if (a.startsWith('-')) {
          usageFail(`unknown option: ${a}`);
        } else if (opts.input === null) {
          opts.input = a;
        } else {
          usageFail(`unexpected argument: ${a}`);
        }
    }
  }
  return opts;
}

function loadRecords(input) {
  if (!input) usageFail('no input (pass a .csv/.json path, or "-" for stdin)');
  let raw;
  try {
    raw = input === '-' ? readFileSync(0, 'utf8') : readFileSync(input, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${input}: ${err.code || err.message}`);
  }
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) throw new Error(`input is empty: ${input}`);

  const looksJson = input !== '-' ? /\.json$/i.test(input) : /^[[{]/.test(trimmed);
  if (looksJson) {
    let data;
    try {
      data = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`invalid JSON in ${input}: ${err.message}`);
    }
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.votes)) return data.votes;
    if (data && Array.isArray(data.records)) return data.records;
    if (data && Array.isArray(data.data)) return data.data;
    throw new Error('JSON input must be an array of votes, or an object with a "votes" array');
  }

  const { headers, records } = parseCsv(trimmed);
  if (headers.length === 0) throw new Error('CSV has no header row');
  return records;
}

/* ───────────────────────────── formatting ───────────────────────────── */

function fmtTs(ms, offsetMin) {
  const d = new Date(ms + offsetMin * 60_000);
  const base = d.toISOString().slice(0, 19).replace('T', ' ');
  if (!offsetMin) return `${base}Z`;
  const sign = offsetMin > 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${base}${sign}${hh}:${mm}`;
}

const pad = (v, w) => String(v).padEnd(w);
const padLeft = (v, w) => String(v).padStart(w);

function baselineLabel(b) {
  if (b.source === 'fixed') return `${b.count} (fixed)`;
  if (b.source === 'peers') return `${b.count} (peer med, n=${b.peerEntries})`;
  return `${b.count} (self-rate)`;
}

function fmtPct(x) {
  return x === null || x === undefined ? '—' : `${(x * 100).toFixed(1)}%`;
}

function describeSignals(s, cfg) {
  const parts = [];
  if (s.viewDelta.provided > 0) {
    parts.push(`view→vote <${cfg.fastViewSeconds}s ${s.viewDelta.fastCount}/${s.viewDelta.provided} (${fmtPct(s.viewDelta.fastShare)})`);
  }
  if (s.clickedBefore.provided > 0) {
    parts.push(`clicked-before ${s.clickedBefore.trueCount}/${s.clickedBefore.provided} (${fmtPct(s.clickedBefore.trueShare)})`);
  }
  if (s.fingerprints.provided > 0) {
    parts.push(`fingerprints ${s.fingerprints.distinct} distinct · repeated ${s.fingerprints.repeated} · multi-voter ${s.fingerprints.multiVoter}`);
  }
  if (s.uaClass.provided > 0) {
    parts.push(`headless/bot UA ${s.uaClass.headlessOrBot}/${s.uaClass.provided} (${fmtPct(s.uaClass.headlessOrBotShare)})`);
  }
  return parts.length ? parts.join(' · ') : 'none provided';
}

function renderText(report, opts) {
  const cfg = report.config;
  const lines = [];
  const s = report.summary;
  lines.push(
    `vote-anomaly-guard ${pkg.version} · ${s.entries} entries · ${s.votes} votes · sliding ${cfg.windowMinutes}m · bucket ${cfg.bucketMinutes}m · min ${cfg.minWindowVotes} votes/window`
  );
  lines.push('');

  if (s.entries === 0) {
    lines.push('No valid votes found.');
    return lines.join('\n');
  }

  const shown = opts.top ? report.entries.slice(0, opts.top) : report.entries;
  const header = ['SEVERITY', 'ENTRY', 'PEAK', 'RATIO', 'BASELINE', 'CV', 'ENTROPY', 'CADENCE'];
  const rows = shown.map((e) => [
    e.severity.toUpperCase(),
    e.entryId,
    String(e.peak.windowCount),
    e.ratio === null ? '—' : `${e.ratio.toFixed(2)}x`,
    baselineLabel(e.baseline),
    e.regularity.verdict === 'insufficient_gaps' ? '—' : e.regularity.cv.toFixed(3),
    e.regularity.verdict === 'insufficient_gaps' ? '—' : e.regularity.normalizedEntropy.toFixed(3),
    e.regularity.verdict.replace('_', ' '),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  lines.push(header.map((h, i) => (i === 0 ? pad(h, widths[i]) : padLeft(h, widths[i]))).join('  '));
  lines.push(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) {
    lines.push(r.map((v, i) => (i === 0 ? pad(v, widths[i]) : padLeft(v, widths[i]))).join('  '));
  }
  if (opts.top && report.entries.length > opts.top) {
    lines.push(`… showing top ${opts.top} of ${report.entries.length} entries (${s.burst} burst · ${s.warn} warn · ${s.ok} ok)`);
  }

  const flagged = report.entries.filter((e) => e.severity !== 'ok');
  if (flagged.length > 0) {
    lines.push('');
    lines.push(`Details — ${s.burst} burst · ${s.warn} warn`);
    for (const e of flagged) {
      const out = opts.tzOffset;
      const ws = Date.parse(e.peak.windowStart);
      const we = Date.parse(e.peak.windowEnd);
      const bs = Date.parse(e.peak.bucketStart);
      lines.push('');
      lines.push(`${e.severity.toUpperCase()}  ${e.entryId}  (${e.totalVotes} votes)`);
      lines.push(
        `  peak window : ${fmtTs(ws, out)} → ${fmtTs(we, out)} · ${e.peak.windowCount} votes (${fmtPct(e.peak.windowShare)} of entry)`
      );
      lines.push(`  peak bucket : ${fmtTs(bs, out)} · ${e.peak.bucketCount} votes (${cfg.bucketMinutes}m bucket)`);
      const b = e.baseline;
      const bNote =
        b.source === 'peers'
          ? `peer median of ${b.peerEntries} entries (min ${cfg.minEntryVotes} votes; peer max ${b.peerMaxMaxWindow})`
          : b.source === 'fixed'
            ? 'fixed by --baseline-count'
            : 'self average rate over the log span (no eligible peers)';
      lines.push(`  baseline    : ${b.count} votes/window · ${bNote} → ratio ${e.ratio.toFixed(2)}x`);
      const rg = e.regularity;
      if (rg.activeGaps === 0) {
        lines.push(
          `  cadence     : ${rg.gaps} gap(s), ${rg.pauses} pause(s) — not enough active gaps to judge cadence → ${rg.verdict.replace('_', ' ')}`
        );
      } else {
        lines.push(
          `  cadence     : ${rg.activeGaps} active gaps${rg.pauses ? ` + ${rg.pauses} pause(s) >${cfg.regularity.pauseSeconds}s` : ''} · mean ${rg.meanGapS}s · sd ${rg.sdGapS}s · CV ${rg.cv} · entropy ${rg.entropyBits} bits (normalized ${rg.normalizedEntropy}) → ${rg.verdict.replace('_', ' ')}`
        );
      }
      lines.push(`  signals     : ${describeSignals(e.signals, cfg)}`);
      lines.push(`  reasons     : ${e.reasons.join(', ')}`);
    }
  }

  lines.push('');
  lines.push(
    `Summary: ${s.burst} burst · ${s.warn} warn · ${s.ok} ok${s.skipped ? ` · ${s.skipped} skipped row(s)` : ''}`
  );
  if (report.warnings.length > 0) {
    lines.push(`Warnings: ${report.warnings.slice(0, 5).join(' | ')}${report.warnings.length > 5 ? ' | …' : ''}`);
  }
  lines.push('A flag is a signal for human review, not a ban. No IPs, e-mails or raw User-Agent strings are used.');
  return lines.join('\n');
}

/* ───────────────────────────── main ───────────────────────────── */

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`vote-anomaly-guard: ${err.message}\n\nRun with --help for usage.`);
      process.exit(64);
    }
    throw err;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (opts.version) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }

  let report;
  try {
    const records = loadRecords(opts.input);
    report = analyzeVotes(records, opts.config);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`vote-anomaly-guard: ${err.message}\n\nRun with --help for usage.`);
      process.exit(64);
    }
    console.error(`vote-anomaly-guard: ${err.message}`);
    process.exit(1);
  }

  if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${renderText(report, opts)}\n`);

  if (opts.failOn) {
    const threshold = SEV_RANK[opts.failOn];
    const hit = report.entries.filter((e) => SEV_RANK[e.severity] >= threshold);
    if (hit.length > 0) {
      console.error(`fail-on ${opts.failOn}: ${hit.length} entr${hit.length === 1 ? 'y' : 'ies'} at or above "${opts.failOn}"`);
      process.exit(2);
    }
  }
}

main();
