# vote-anomaly-guard

**차단이 아니라 신호.** 실시간 투표 대회에서 "10분에 70표" 같은 급증을 슬라이딩 창 · 기준선 비율 · 간격 규칙성으로 탐지하는 의존성 0개 Node.js(ESM) CLI·라이브러리.

`Node 18+` · `zero dependencies` · `MIT` · `no PII required`

**한국어** | [English](#english)

---

## 한국어

### 무엇인가

익명화된 투표 타임스탬프 로그(CSV 또는 JSON, 투표 1건 = 1행) 하나만 넣으면, 작품(entry)마다

1. **슬라이딩 창 급증** — `windowMinutes`(기본 10분) 길이의 가장 빽빽한 연속 창과 그 안의 표 수(고정 `bucketMinutes` 버킷 기준값도 함께),
2. **급증 비율(burst ratio)** — 그 피크 표 수 ÷ 기준선(다른 작품들의 피크 중앙값, 또는 지정한 고정값),
3. **최소 표 임계값** — 한 창에 `minWindowVotes`표 이상이어야만 플래그(작은 표 수에 대한 과민 반응 방지),
4. **간격 규칙성** — 피크 창 안의 투표 간격들로 변동계수(CV)와 정규화 Shannon 엔트로피를 계산해 사람다운/기계적인 케이던스인지 판정,
5. **심각도** — `ok` / `warn` / `burst`

를 계산해 알려줍니다.

투표 버튼을 잠그거나 요청을 막는 도구가 **아닙니다**. 원본 로그를 수정·삭제하지 않고, 사람이 검토하거나 집계에서 분리할 수 있는 **신호**만 만듭니다.

### 왜 만들었나 — 실제 사건 하나

2026년 12월 22일, 온라인 AI 창작 등단전 **첫선(cheotseon.com)** 1회차 운영 중 한 출품작에서 이런 패턴이 관찰됐습니다. (작품명·제출자 정보는 공개하지 않습니다.)

- 117표 중 **111표(약 95%)가 두 번의 짧은 창**에 몰렸습니다.
- 큰 창은 **796초(13분 16초) 동안 89표**, 그중 **70표가 하나의 10분 버킷**에 들어갔습니다. 총 표 수가 비슷한 비교 작품 4개의 10분 최대값은 4~5표였습니다.
- 그 89표 중 81표(91.0%)가 열람 뒤 2초 안에, 10표는 같은 초에 찍혔고, 그 13분 동안 작품 클릭은 0건이었습니다. 89표 모두 서로 다른 단방향 지문(one-way fingerprint)이었습니다 — 즉 IP 단위 속도 제한으로는 거의 걸리지 않는 흐름입니다.
- 운영팀은 속도 제한(429) · 즉시 차단(403) · 10초 버튼 잠금 같은 "문 닫는 방어"를 거부하고 **비파괴 신호 계층**을 붙였습니다. 원본 투표 행은 `1,055 → 1,055` 그대로 두고, 되돌릴 수 있는 스위치로 111표를 집계에서 분리해 유효표 6표만 남겼습니다. (플래그는 제재가 아니라 집계 판단입니다.)
- 관찰·설계·한계는 공개 기술 노트로 정리했습니다: **DOI [10.5281/zenodo.25527930](https://doi.org/10.5281/zenodo.25527930)** — *When One 10-Minute Bucket Holds 70 Votes: A Non-Destructive Integrity Note from a Live Open Contest* (2026-12-22, CC BY 4.0)
- 같은 시리즈: DOI 1호 [10.5281/zenodo.25469615](https://doi.org/10.5281/zenodo.25469615) (2026-12-21 스냅샷 리포트) · DOI 3호 [10.5281/zenodo.25636119](https://doi.org/10.5281/zenodo.25636119) (2026-12-26 실측 리포트)

이 도구는 그 사건에서 실제로 쓴 신호(10분 창 표 수, 열람→투표 지연, 클릭 여부, 지문)를 일반화한 것입니다. "요청을 막는 방어"보다 "집계에서 분리할 수 있는 신호"가 먼저라는 판단이 출발점입니다.

### 빠른 시작

```bash
node bin/cli.js demo/sample_votes.csv --tz-offset 540   # 표 + 비정상 작품 상세
node bin/cli.js demo/sample_votes.csv --json            # 전체 리포트 JSON
node --test                                             # 테스트 39개
```

`demo/sample_votes.csv`는 **100 % 합성 데이터**(599표 · 14작품 · 고정 시드 생성기 `demo/generate_sample.mjs`)입니다. 실제 투표자·IP·이메일·쿠키·DB 행은 하나도 없습니다. 자세한 구성은 [`demo/README.md`](demo/README.md) 참고.

### 출력 예시

```text
$ node bin/cli.js demo/sample_votes.csv --tz-offset 540

vote-anomaly-guard 1.0.0 · 14 entries · 599 votes · sliding 10m · bucket 10m · min 10 votes/window

SEVERITY                   ENTRY  PEAK   RATIO            BASELINE     CV  ENTROPY            CADENCE
--------  ----------------------  ----  ------  ------------------  -----  -------  -----------------
BURST      demo-entry-main-burst    70  23.33x  3 (peer med, n=13)  0.474    0.540            regular
BURST     demo-entry-short-burst    16   5.33x  3 (peer med, n=13)  0.000    0.000            regular
WARN         demo-entry-elevated    10   3.33x  3 (peer med, n=13)      —        —  insufficient gaps
OK                  demo-entry-c     6   2.00x  3 (peer med, n=13)      —        —  insufficient gaps
…

Details — 2 burst · 1 warn

BURST  demo-entry-main-burst  (117 votes)
  peak window : 2026-12-22 12:10:03+09:00 → 2026-12-22 12:19:55+09:00 · 70 votes (59.8% of entry)
  peak bucket : 2026-12-22 12:10:00+09:00 · 70 votes (10m bucket)
  baseline    : 3 votes/window · peer median of 13 entries (min 5 votes; peer max 16) → ratio 23.33x
  cadence     : 67 active gaps + 2 pause(s) >30s · mean 7.313s · sd 3.469s · CV 0.474 · entropy 1.794 bits (normalized 0.54) → regular
  signals     : view→vote <3s 96/117 (82.1%) · clicked-before 2/117 (1.7%) · fingerprints 104 distinct · repeated 13 · multi-voter 0 · headless/bot UA 0/117 (0.0%)
  reasons     : burst_ratio_vs_baseline, regular_cadence

Summary: 2 burst · 1 warn · 11 ok
```

`--tz-offset 540`은 표시용 시간대(분, KST)입니다. 기본은 UTC(`Z`)이고, 버킷 경계는 10분 단위라 시간대 오프셋이 10분의 배수면 버킷 구분은 달라지지 않습니다.

### 판정 규칙

모든 임계값은 설정으로 바꿀 수 있고, 기본값은 다음과 같이 동작합니다.

**기준선(baseline)** — 창당 표 수

| source | 조건 | 값 |
|---|---|---|
| `peers` (기본) | 전체 표가 `minEntryVotes`(5) 이상인 다른 작품이 1개 이상 | 그 작품들의 **피크 창 표 수의 중앙값** (최소 1로 보정) |
| `fixed` | `baselineCount` / `--baseline-count` 지정 | 지정한 값 |
| `self-rate` | 위 둘 다 없음(단일 작품 로그 등) | 그 작품의 전체 표 ÷ 로그가 걸친 창 수 (최소 1) |

**심각도**

| severity | 조건 |
|---|---|
| `burst` | 피크 창 표 수 ≥ `minWindowVotes` **그리고** ratio ≥ `burstRatio` **그리고** 간격이 `regular` (또는 `requireRegularityForBurst: false`) |
| `warn` | 피크 창 표 수 ≥ `minWindowVotes` **그리고** (ratio ≥ `warnRatio` 또는 ratio ≥ `burstRatio`인데 간격이 `regular` 아님) |
| `ok` | 그 외 |

`minShareOfEntryVotes`(기본 0 = 끔)를 설정하면 피크 창이 작품 전체 표의 그 비율 이상일 때만 `warn`/`burst`가 됩니다.

**간격 규칙성(regularity)** — 피크 창 안의 연속 투표 시각 차이(간격)로 계산

- `pauseSeconds`(기본 30초)보다 긴 간격은 **멈춤(pause)**으로 세기만 하고 규칙성 통계에서는 뺍니다. (실제 사건 창에도 표가 0인 1분이 끼어 있었습니다.)
- 활성 간격 수 < `minGaps`(6) → `insufficient_gaps`, `regular = false`
- 그 외: 변동계수 `CV = sd / mean` ≤ `maxCv`(0.55) **그리고** 정규화 엔트로피 ≤ `maxNormalizedEntropy`(0.8)이면 `regular`
- 엔트로피는 간격을 10개 로그 구간(`<1s, 1-2s, 2-3s, 3-5s, 5-8s, 8-13s, 13-21s, 21-34s, 34-55s, 55s+`)에 넣어 `H / log2(10)`으로 정규화합니다. 0에 가까울수록 한 구간에 몰린, 기계적인 리듬입니다.

**해석 주의** — `burst`는 "이 창은 평소의 열람 → 감상 → 투표 경로를 벗어났다"는 신호입니다. *누가 · 왜 · 어떤 도구로* 했는지는 말하지 않습니다(자동화 스크립트와 사람 릴레이도 구분하지 못합니다). 플래그는 제재가 아니라 사람 검토·집계 분리용 판단 재료입니다.

### 입력 형식

**CSV** — 첫 줄에 헤더. 인식하는 열(둘 중 아무 이름이나):

| 열 | 필수 | 설명 |
|---|---|---|
| `entry_id` / `entryId` | ✅ | 작품(출품작) 식별자 |
| `ts` / `timestamp` | ✅ | ISO 8601 (`2026-12-22T12:10:03+09:00` 또는 `…Z`), epoch 초(< 1e11) 또는 ms 숫자도 허용 |
| `voter_id` / `voterId` | — | 브라우저가 발급한 익명 토큰 등 **의사식별자** (IP·이메일 금지) |
| `view_delta_s` / `viewDeltaS` | — | 같은 방문자의 직전 열람 → 투표까지 걸린 초 |
| `clicked_before` / `clickedBefore` | — | 투표 전 같은 방문자의 작품 클릭 여부 (`true`/`false`/`1`/`0`) |
| `fingerprint` / `fp_hash` | — | IP+UA 등을 단방향으로 해시한 지문 (원문은 넣지 않음) |
| `ua_class` / `uaClass` | — | UA 분류(예: `mobile_safari`, `desktop_chrome`, `headless_or_bot`). **UA 원문 금지** |

**JSON** — 객체 배열, 또는 `{ "votes": [ … ] }`:

```json
[
  {
    "entryId": "entry-1",
    "ts": "2026-12-22T12:10:03+09:00",
    "voterId": "v-001",
    "viewDeltaS": 1,
    "clickedBefore": false,
    "fingerprint": "fp-1a2b3c4d",
    "uaClass": "mobile_safari"
  }
]
```

선택 열들은 비워 두어도 됩니다. 있으면 `signals`로 요약해 표에 함께 보여 줍니다(빠른 열람→투표 비율, 클릭 선행 비율, 서로 다른 방문자가 같은 지문을 쓴 경우, `headless_or_bot` 분류 수). 신호는 판정에 끼어들지 않고 검토용 맥락으로만 붙습니다.

### CLI 옵션

| CLI 플래그 | 설정 키 | 기본값 | 의미 |
|---|---|---:|---|
| `--window <분>` | `windowMinutes` | 10 | 슬라이딩 창 길이 |
| `--bucket <분>` | `bucketMinutes` | 10 | 고정 버킷 길이(표시용) |
| `--min-window-votes <n>` | `minWindowVotes` | 10 | 플래그에 필요한 한 창 최소 표 수 |
| `--min-entry-votes <n>` | `minEntryVotes` | 5 | 기준선 피어에 포함될 최소 총 표 수 |
| `--warn-ratio <x>` | `warnRatio` | 2.5 | `warn` 기준 배수 |
| `--burst-ratio <x>` | `burstRatio` | 4 | `burst` 기준 배수 (`≥ warnRatio`) |
| `--min-share <0..1>` | `minShareOfEntryVotes` | 0 (끔) | 피크 창이 작품 전체 표에서 차지해야 하는 최소 비율 |
| `--baseline-count <n>` | `baselineCount` | — | 기준선 고정값(창당 표 수) |
| `--no-regularity` | `requireRegularityForBurst: false` | `true` | 비율만으로 `burst` 판정 |
| `--fast-view-seconds <s>` | `fastViewSeconds` | 3 | `view_delta_s`가 이보다 작으면 빠른 열람→투표 |
| `--min-gaps <n>` | `regularity.minGaps` | 6 | 규칙성 판정에 필요한 활성 간격 수 |
| `--max-cv <x>` | `regularity.maxCv` | 0.55 | 활성 간격 CV 상한 |
| `--max-entropy <x>` | `regularity.maxNormalizedEntropy` | 0.8 | 정규화 엔트로피 상한(0..1) |
| `--pause-seconds <s>` | `regularity.pauseSeconds` | 30 | 이보다 긴 간격은 '멈춤'으로 제외 |
| `--json` | — | — | 전체 리포트를 JSON으로 출력 |
| `--top <n>` | — | 전체 | 표에 상위 n개 작품만 표시 |
| `--tz-offset <분>` | — | 0 (UTC) | 표시용 시간대(KST = 540) |
| `--fail-on <warn\|burst>` | — | 안 함 | 해당 심각도 이상이면 종료 코드 2 (CI·cron용) |

종료 코드: `0` 정상 · `1` 입력/실행 오류 · `2` `--fail-on` 조건 충족 · `64` 사용법 오류. 입력은 파일 경로 또는 표준입력(`-`)이며, `.json`은 JSON으로, 나머지는 CSV로 읽습니다.

### 라이브러리로 쓰기

```js
import { analyzeVotes } from './src/detect.js'; // npm 패키지라면 'vote-anomaly-guard'
// JSON 입력이면 CSV 파서도 함께: import { parseCsv } from './src/csv.js';

const report = analyzeVotes(votes, {
  windowMinutes: 10,
  minWindowVotes: 10,
  burstRatio: 4,
});

for (const e of report.entries.filter((e) => e.severity !== 'ok')) {
  console.log(e.entryId, e.severity, e.peak.windowCount, e.ratio, e.regularity.verdict);
}
```

- `analyzeVotes(votes, options)` → `{ tool, schemaVersion, generatedAt, config, summary, warnings, entries }`
- `entries[]` 항목: `entryId`, `totalVotes`, `severity`, `reasons[]`, `peak{ windowStart, windowEnd, windowCount, windowShare, bucketStart, bucketCount }`, `baseline{ count, source, peerEntries, peerMedianMaxWindow, peerMaxMaxWindow }`, `ratio`, `regularity{ gaps, pauses, activeGaps, meanGapS, sdGapS, cv, entropyBits, normalizedEntropy, bins, verdict, regular, thresholds }`, `signals{ viewDelta, clickedBefore, fingerprints, uaClass }`
- 내보내기: `analyzeVotes`, `computeRegularity`, `normalizeVote`, `parseTimestamp`, `resolveConfig`, `DEFAULT_CONFIG`, `SCHEMA_VERSION`
- `src/`는 Node 내장 모듈을 쓰지 않는 순수 ESM입니다(의존성 0). Cloudflare Worker 같은 엣지 런타임에도 그대로 번들할 수 있습니다.

### 설계 원칙 — 비파괴 · 개인정보 최소화

- **입력을 바꾸지 않습니다.** 원본 로그를 수정·삭제하지 않고 판정 결과만 따로 돌려줍니다. "집계 제외"는 호출하는 쪽이 `excluded` 같은 별도 표시로 결정할 일입니다.
- **개인정보를 요구하지 않습니다.** 이 도구는 IP 주소, 이메일, 원문 User-Agent, 쿠키를 받지도 저장하지도 않습니다. `voterId`·`fingerprint`는 호출자가 이미 익명화한 의사식별자를 넣는 선택 칸입니다. `ua_class`도 분류값만 받습니다.
- **문 닫는 방어를 거부합니다.** 429·403·버튼 잠금 대신 신호를 남기고, 오탐이 나도 나중에 되돌릴 수 있게 합니다.
- **의존성 0.** `src/` + `bin/` 전체가 표준 Node API(파일 읽기)만 씁니다. 네트워크 호출이 없습니다.

### 한계 (정직한 주의)

- **자동화 스크립트인지 사람 릴레이인지 구분하지 못합니다.** 5~8초 리듬은 자동화 쪽 무게를 싣지만 추론일 뿐입니다.
- **지문은 단방향 요약을 전제로 합니다.** 원문 브라우저 문자열을 저장하지 않으면 인앱 브라우저·데스크톱·봇 클라이언트를 나눌 수 없습니다.
- **voterId는 브라우저가 만드는 값**이라 재발급·위조가 가능합니다.
- **"부정"이라는 독립된 정답(ground truth)은 없습니다.** 이 판단은 내부 분포와 비교 작품들에 대한 상대적 평가입니다.
- **플래그는 제재가 아닙니다.** 111표 제외는 집계 판단이지 사람에 대한 판정이 아니며, 소명 절차는 별개입니다.
- **작은 표본에서는 조용합니다.** 한 창에 `minWindowVotes`표가 안 차면 뭐가 몰려도 `ok`입니다. 기준선은 `--baseline-count`나 여러 작품이 담긴 로그로 주는 것이 가장 안정적입니다.

### 데모 데이터

`demo/sample_votes.csv`는 고정 시드의 `demo/generate_sample.mjs`가 만든 **합성** 로그입니다(599표 · 14작품). `demo-entry-main-burst`의 시간 모양은 DOI 2호 노트에 공개된 익명 집계 수치(117표 · 796초 89표 · 10분 버킷 70표 · 22표 창)를 재현하도록 만들었고, 나머지 작품은 일반 트래픽입니다 — 어느 것도 실제 운영 로그의 복사본이 아닙니다. 재생성: `node demo/generate_sample.mjs`.

### 테스트

```bash
node --test
```

`test/detect.test.mjs` — 정규화 트래픽 대 10분 70표 급증 대 짧은 버스트, 임계값 게이트, 기준선 3종, 간격 규칙성(CV·엔트로피·멈춤 제외), 신호 집계, 입력 불변성, 합성 데이터 검사. `test/cli.test.mjs` — CSV/JSON/stdin 입력, 옵션 전달, 종료 코드.

### 라이선스 · 인용

MIT © 2026 BAEKON — [`LICENSE`](LICENSE)

```bibtex
@misc{baekon2026whenone,
  author       = {BAEKON},
  title        = {When One 10-Minute Bucket Holds 70 Votes: A Non-Destructive Integrity Note from a Live Open Contest},
  month        = dec,
  year         = 2026,
  publisher    = {Zenodo},
  version      = {1.0},
  doi          = {10.5281/zenodo.25527930},
  url          = {https://doi.org/10.5281/zenodo.25527930}
}
```

- 시리즈: [DOI 1호 10.5281/zenodo.25469615](https://doi.org/10.5281/zenodo.25469615) · [DOI 2호 10.5281/zenodo.25527930](https://doi.org/10.5281/zenodo.25527930) · [DOI 3호 10.5281/zenodo.25636119](https://doi.org/10.5281/zenodo.25636119)
- 플랫폼: [cheotseon.com](https://cheotseon.com) · 공개 리포트: [cheotseon.com/report](https://cheotseon.com/report)

---

## English

**vote-anomaly-guard** is a zero-dependency Node.js (ESM) CLI and library that turns an anonymised vote
log (one row per vote, CSV or JSON) into per-entry **burst signals**: a sliding-window peak, its ratio to
a peer baseline, a minimum-vote gate, an interval-regularity check (coefficient of variation + normalised
Shannon entropy of gaps, with long pauses excluded), and a severity of `ok` / `warn` / `burst`.
It is a flag for human review or an aggregation choice — **not a ban**; it never rewrites or deletes
rows, and it needs no IP addresses, e-mails, raw User-Agent strings or cookies.

It grew out of a real incident on a live open contest (Cheotseon, Dec 2026): one entry received 117
votes, 111 of them (~95 %) in two short windows; 89 votes in 796 s with **70 inside a single 10-minute
bucket** while comparable entries peaked at 4–5; 81 of 89 votes arrived within 2 s of the page view and
10 in the same second — all with distinct one-way fingerprints. The operators refused hard gates and
added a non-destructive signal layer instead. Technical note:
[doi:10.5281/zenodo.25527930](https://doi.org/10.5281/zenodo.25527930) (CC BY 4.0). Series:
[1st](https://doi.org/10.5281/zenodo.25469615) · [3rd](https://doi.org/10.5281/zenodo.25636119).

### Quick start

```bash
node bin/cli.js demo/sample_votes.csv --tz-offset 540   # table + details
node bin/cli.js demo/sample_votes.csv --json            # full report
node --test                                             # 39 tests
```

`demo/sample_votes.csv` is 100 % synthetic (599 votes, 14 entries, seeded generator
`demo/generate_sample.mjs`); its main entry reconstructs the public anonymised timing shape from the note.

### How a decision is made (defaults)

- **baseline** — median of the peak-window counts of peer entries that have ≥ `minEntryVotes` (5) votes
  (`source: "peers"`), or a fixed `baselineCount`, or the entry's own average rate over its log span
  when there are no eligible peers. Floored at 1 vote/window.
- **burst** — peak window votes ≥ `minWindowVotes` (10) **and** ratio ≥ `burstRatio` (4) **and** the
  cadence in the peak window is `regular` (CV ≤ 0.55 and normalised entropy ≤ 0.8 over gaps ≤
  `pauseSeconds` (30 s), at least `minGaps` (6) active gaps) — or set `requireRegularityForBurst: false`.
- **warn** — peak ≥ `minWindowVotes` and (ratio ≥ `warnRatio` (2.5), or ratio ≥ `burstRatio` without a
  regular cadence).
- **ok** — otherwise. Optional `minShareOfEntryVotes` adds a share gate.

### Input

CSV header `entry_id,ts[,voter_id,view_delta_s,clicked_before,fingerprint,ua_class]` (camelCase aliases
accepted; `ts` is ISO 8601 with an offset, or epoch s/ms) or a JSON array / `{ "votes": [...] }` of
`{ entryId, ts, voterId?, viewDeltaS?, clickedBefore?, fingerprint?, uaClass? }`.

### Library

```js
import { analyzeVotes } from './src/detect.js';

const report = analyzeVotes(votes, { windowMinutes: 10, minWindowVotes: 10, burstRatio: 4 });
// report.entries[i]: { entryId, severity, reasons, peak, baseline, ratio, regularity, signals }
```

### Options (CLI flag ← config key, default)

`--window` ← `windowMinutes` 10 · `--bucket` ← `bucketMinutes` 10 · `--min-window-votes` ←
`minWindowVotes` 10 · `--min-entry-votes` ← `minEntryVotes` 5 · `--warn-ratio` ← `warnRatio` 2.5 ·
`--burst-ratio` ← `burstRatio` 4 · `--min-share` ← `minShareOfEntryVotes` 0 · `--baseline-count` ←
`baselineCount` none · `--no-regularity` ← `requireRegularityForBurst` false · `--fast-view-seconds` ←
`fastViewSeconds` 3 · `--min-gaps` ← `regularity.minGaps` 6 · `--max-cv` ← `regularity.maxCv` 0.55 ·
`--max-entropy` ← `regularity.maxNormalizedEntropy` 0.8 · `--pause-seconds` ← `regularity.pauseSeconds`
30 · `--json` · `--top <n>` · `--tz-offset <minutes>` · `--fail-on <warn|burst>` (exit 2).
Exit codes: 0 ok · 1 runtime/input error · 2 `--fail-on` hit · 64 usage error. Read from stdin with `-`.

### Caveats

The data can say that a window departed from the ordinary view → read → experience → vote path; they
cannot say who, why, or with what tool. Automation script vs human relay is not distinguishable; a
one-way fingerprint hides browser detail; voter keys are minted client-side and can be reissued; there
is no independent ground truth for "invalid"; a flag is not a sanction; the tool stays quiet below
`minWindowVotes` and on single-entry logs without a baseline. The sample demo is synthetic.

### License & citation

MIT © 2026 BAEKON. Cite the note: BAEKON (2026). *When One 10-Minute Bucket Holds 70 Votes: A
Non-Destructive Integrity Note from a Live Open Contest*. Zenodo. https://doi.org/10.5281/zenodo.25527930
· Platform: [cheotseon.com](https://cheotseon.com) · Public report: [cheotseon.com/report](https://cheotseon.com/report)
