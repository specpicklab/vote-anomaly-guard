import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, 'bin', 'cli.js');
const DEMO = path.join(ROOT, 'demo', 'sample_votes.csv');
const PKG = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const run = (args, opts = {}) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ROOT, ...opts });

const tmp = mkdtempSync(path.join(os.tmpdir(), 'vote-anomaly-guard-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('cli: --json on the demo prints a parseable report and exits 0', () => {
  const res = run([DEMO, '--json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.tool, 'vote-anomaly-guard');
  assert.equal(report.summary.entries, 14);
  assert.equal(report.summary.votes, 599);
  assert.equal(report.summary.burst, 2);
  assert.equal(report.summary.warn, 1);
  assert.equal(report.entries[0].entryId, 'demo-entry-main-burst');
  assert.equal(report.entries[0].peak.windowCount, 70);
});

test('cli: human-readable table shows severities and KST timestamps with --tz-offset 540', () => {
  const res = run([DEMO, '--tz-offset', '540']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /2 burst · 1 warn · 11 ok/);
  assert.match(res.stdout, /BURST\s+demo-entry-main-burst\s+70\s+23\.33x/);
  assert.match(res.stdout, /BURST\s+demo-entry-short-burst\s+16\s+5\.33x/);
  assert.match(res.stdout, /WARN\s+demo-entry-elevated\s+10\s+3\.33x/);
  assert.match(res.stdout, /2026-12-22 12:10:03\+09:00 → 2026-12-22 12:19:55\+09:00 · 70 votes/);
  assert.match(res.stdout, /not a ban/);
});

test('cli: --top limits the table', () => {
  const res = run([DEMO, '--top', '3']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /showing top 3 of 14 entries/);
});

test('cli: --fail-on burst exits 2 when a burst exists, 0 when it does not', () => {
  const hit = run([DEMO, '--fail-on', 'burst']);
  assert.equal(hit.status, 2);
  assert.match(hit.stderr, /fail-on burst: 2 entries at or above "burst"/);

  const quiet = path.join(tmp, 'quiet.csv');
  writeFileSync(
    quiet,
    [
      'entry_id,ts',
      'quiet-a,2026-12-20T10:00:00+09:00',
      'quiet-a,2026-12-21T10:00:00+09:00',
      'quiet-b,2026-12-20T11:00:00+09:00',
      'quiet-b,2026-12-21T11:00:00+09:00',
    ].join('\n')
  );
  const pass = run([quiet, '--fail-on', 'burst']);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /0 burst · 0 warn · 2 ok/);
});

test('cli: JSON input (array and {votes}) gives the same result as CSV', () => {
  const csvReport = JSON.parse(run([DEMO, '--json']).stdout);
  const csvVotes = [];
  const lines = readFileSync(DEMO, 'utf8').trim().split('\n');
  const head = lines[0].split(',');
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    csvVotes.push({
      entryId: cells[head.indexOf('entry_id')],
      ts: cells[head.indexOf('ts')],
      voterId: cells[head.indexOf('voter_id')],
      viewDeltaS: Number(cells[head.indexOf('view_delta_s')]),
      clickedBefore: cells[head.indexOf('clicked_before')] === 'true',
      fingerprint: cells[head.indexOf('fingerprint')],
      uaClass: cells[head.indexOf('ua_class')],
    });
  }
  const arrFile = path.join(tmp, 'votes.json');
  writeFileSync(arrFile, JSON.stringify(csvVotes));
  const objFile = path.join(tmp, 'votes-obj.json');
  writeFileSync(objFile, JSON.stringify({ votes: csvVotes }));

  for (const file of [arrFile, objFile]) {
    const rep = JSON.parse(run([file, '--json']).stdout);
    assert.deepEqual(rep.summary, csvReport.summary);
    assert.deepEqual(rep.entries.map((e) => [e.entryId, e.severity, e.peak.windowCount]), csvReport.entries.map((e) => [e.entryId, e.severity, e.peak.windowCount]));
  }
});

test('cli: reads from stdin with "-"', () => {
  const csv = readFileSync(DEMO, 'utf8');
  const res = run(['-', '--json'], { input: csv });
  assert.equal(res.status, 0, res.stderr);
  const rep = JSON.parse(res.stdout);
  assert.equal(rep.summary.votes, 599);
  assert.equal(rep.summary.burst, 2);
});

test('cli: options reach the detector (--baseline-count, --min-window-votes, --no-regularity)', () => {
  const fixed = JSON.parse(run([DEMO, '--json', '--baseline-count', '6']).stdout);
  const main = fixed.entries.find((e) => e.entryId === 'demo-entry-main-burst');
  assert.equal(main.baseline.source, 'fixed');
  assert.equal(main.ratio, 11.67);

  const highMin = JSON.parse(run([DEMO, '--json', '--min-window-votes', '100']).stdout);
  assert.equal(highMin.summary.burst, 0);
  assert.equal(highMin.summary.warn, 0);

  const relaxed = JSON.parse(run([DEMO, '--json', '--no-regularity']).stdout);
  assert.equal(relaxed.summary.burst, 2);
  assert.equal(relaxed.config.requireRegularityForBurst, false);
});

test('cli: --help and --version exit 0', () => {
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /--fail-on/);
  const ver = run(['--version']);
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), PKG.version);
});

test('cli: usage errors exit 64, missing input exits 1', () => {
  const unknown = run([DEMO, '--nope']);
  assert.equal(unknown.status, 64);
  assert.match(unknown.stderr, /unknown option: --nope/);

  const noInput = run([]);
  assert.equal(noInput.status, 64);

  const missing = run([path.join(tmp, 'does-not-exist.csv')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot read/);

  const badJson = path.join(tmp, 'bad.json');
  writeFileSync(badJson, '{ nope');
  const bad = run([badJson]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /invalid JSON/);
});

test('cli: skips invalid rows and still reports', () => {
  const file = path.join(tmp, 'mixed.csv');
  writeFileSync(
    file,
    ['entry_id,ts', 'a,2026-12-20T10:00:00+09:00', 'a,', ',2026-12-20T10:01:00+09:00', 'a,2026-12-20T10:05:00+09:00'].join('\n')
  );
  const rep = JSON.parse(run([file, '--json']).stdout);
  assert.equal(rep.summary.skipped, 2);
  assert.equal(rep.summary.votes, 2);
  assert.equal(rep.warnings.length, 2);
});
