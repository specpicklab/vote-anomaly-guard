# Demo dataset — `sample_votes.csv`

**100 % synthetic.** Every row is fabricated by `generate_sample.mjs` (fixed seeds, deterministic).
There are no real voters, votes, IP addresses, e-mails, cookies, fingerprints or database rows here.

- `599` votes · `14` entries · `2026-12-12 00:00` → `2026-12-22 21:00` KST
- Columns: `entry_id, ts (ISO 8601, +09:00), voter_id (synthetic pseudonym), view_delta_s, clicked_before, fingerprint (synthetic digest), ua_class`
- Regenerate: `node demo/generate_sample.mjs` (writes this file) · `node demo/generate_sample.mjs --stdout`

## What is in it

| entry | votes | shape | expected |
|---|---:|---|---|
| `demo-entry-a` … `demo-entry-k` (11 entries) | 104, 100, 53, 46, 32, 28, 21, 18, 12, 9, 7 | ordinary traffic spread over 11 days; busiest 10-minute window holds 4, 5, 6, 6, 3, 2, 2, 2, 2, 1, 1 votes | `ok` |
| `demo-entry-elevated` | 28 | 10 votes inside 10 minutes, but clumped/irregular gaps (3 votes in one second, then long pauses) | `warn` |
| `demo-entry-short-burst` | 24 | 16 votes in 45 seconds, one every 3.0 s | `burst` |
| `demo-entry-main-burst` | 117 | 6 organic votes + 22 votes in 431 s (Dec 20) + **89 votes in 796 s (Dec 22) with 70 inside the 12:10 KST 10-minute bucket**; cadence ≈ 5–8 s with a 0-vote minute | `burst` |

The timing shape of `demo-entry-main-burst` is a reconstruction of the **anonymised aggregate
figures** published in the public technical note
[10.5281/zenodo.25527930](https://doi.org/10.5281/zenodo.25527930): 117 votes; 111 in two windows;
89 votes in 796 s; 70 in one 10-minute bucket; 81 of 89 votes within 2 s of the view; 10 in the
same second; no clicks in the window; 89 distinct one-way fingerprints. It is still synthetic data
built to exercise the same pattern — not a copy of any production log.

## Quick look

```bash
node bin/cli.js demo/sample_votes.csv --tz-offset 540
node bin/cli.js demo/sample_votes.csv --json
node bin/cli.js demo/sample_votes.csv --baseline-count 6 --tz-offset 540
```
