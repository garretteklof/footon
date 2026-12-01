# Garmin sync

`@footon/sync` is a reusable importer. It reads Garmin through `@footon/garmin`, writes activities to Blocks and measurements to Vitals, and records import coverage in Storage. It has no executable or Hermes dependency. Use Footon's CLI for account authentication, binding, and imports.

## Setup and commands

Initialize Footon and create an athlete first. In the examples, omit `--athlete alex` when the database has exactly one athlete.

```sh
footon integrations garmin auth --athlete alex
footon integrations garmin bind --athlete alex
footon sync backfill --athlete alex --all
footon sync backfill --athlete alex --from 2026-10-01 --to 2026-10-07
footon sync enrich --athlete alex --limit 10
footon sync metrics --athlete alex --days 14
footon sync import --athlete alex --days 14
footon sync coverage --athlete alex --from 2026-10-01 --to 2026-10-07 --json
```

`auth` prompts for credentials without printing them. For non-interactive credentials, inject `GARMIN_EMAIL` and `GARMIN_PASSWORD` into the process environment. MFA requires a terminal, including when credentials were supplied through the environment. To renew an unusable saved login, use `auth --replace`; a successful replacement for a bound athlete must match the existing account. Tokens are scoped to the athlete under `FOOTON_HOME`, not found through the default Garmin client path.

`bind` verifies the authenticated Garmin profile and associates it with the athlete in SQLite. It refuses to reassign a binding or bind the same account to another athlete. Imports verify the binding again before requesting datasets. Earlier imported data cannot establish a binding.

`backfill --all` starts at Garmin's earliest recorded activity. Garmin exposes no account creation date, so the reported start is an estimate and the report says so; without activities the import covers a bounded 10-year horizon. `--all` and explicit ranges are both split into 90-day windows. Every window is checked against the per-dataset coverage ledger first, so an interrupted import resumes at the first uncovered day and completed windows are not repeated. Rate-limited requests retry with `Retry-After` up to three times and 60 seconds per wait; once exhausted, further requests for that account stop and the job is deferred until the provider deadline, while other athletes remain eligible. The report separates queried dates (`coverage`), returned records (`totals`), and provider limits (`limitations`, which flags leading windows Garmin answered with no records). `--dry-run` contacts Garmin but uses in-memory tokens and does not write imported data, coverage, or provider status. `coverage` is local and does not require tokens. Recurring schedules are opt-in via `footon sync schedule`; history is a finite queued request, not a recurring job.

Incremental `sync` is unchanged. It defaults to seven lookback days and revisits the earliest uncovered day plus the overlap before it, so recent and incomplete days stay fresh after a backfill.

## Imported data

| Garmin data | Footon record | Normalization |
| --- | --- | --- |
| Activities | Blocks completed activities | Distance and elevation stay in meters. Durations stay in seconds. Heart rate stays in beats per minute. |
| Resting heart rate | Vitals observation | Beats per minute. The daily date uses local noon in the configured time zone. |
| Nightly HRV | Vitals observation | `lastNightAvg` in milliseconds. The daily date uses local noon in the configured time zone. |
| Sleep duration | Vitals observation | `totalSleepTimeInSeconds` converted to minutes. The daily date uses local noon in the configured time zone. |
| Weight | Vitals observation | Garmin grams converted to kilograms. Stable sample IDs deduplicate weigh-ins. |

Garmin activity start times use `startTimeGMT` when present. The importer uses `startTimeLocal` only when GMT time is absent. It maps known activity types to Blocks types and maps other types to `other`.

Missing values do not become zero. The importer skips missing measurements and reports malformed records. It does not import body composition, FIT files, GPS tracks, or activity streams.

## Activity detail and training metrics

`sync enrich` adds Garmin's own workout detail to completed activities: auto laps from `activities.splits` (distance, duration, moving time, heart rate, cadence, power, calories, elevation), time in heart-rate and power zones, and weather. Weather arrives in the account's measurement system (`statute_us` or `metric`) and is stored in Celsius and kph; if Garmin does not report the system, weather is left empty rather than guessing.

Enrichment is queued, not exhaustive. It selects activities with no stored detail, newest first, and writes one row per activity, so a later run resumes at the first unenriched activity and never re-downloads a completed one. `--limit` bounds a run (default 25, max 200) and `--from`/`--to` restrict the queue. Failed activities stay queued and are retried. Each activity costs four requests, issued one at a time with a short pause rather than in parallel. The remaining client capabilities are intentionally not fetched per activity: the `details` time series (large chart/polyline payloads), `typedsplits`, `split_summaries`, and original-file downloads.

`sync import` enriches automatically: after the incremental import it runs one bounded enrichment batch (`--enrich-limit`, default 25; `--no-enrich` to skip). Because the queue is newest first, newly imported activities are enriched immediately and the historical backlog drains a batch per run. Rerunning is safe and resumes where the last run stopped.

Throttling is handled in two stages. Individual requests retry with `Retry-After` up to three times; if Garmin still refuses, the batch stops instead of hammering the account and records a cooldown (`deferred_until` in `sync_state`, never longer than an hour). Later runs inside that cooldown make no provider request and report the backlog as deferred. Coverage, backlog, failures, and the cooldown are visible in `sync import --json`, `sync enrich`, and `footon system doctor`.

All mutable Garmin operations share one atomic per-athlete SQLite claim across manual and scheduled runs, including bind and credential replacement. A competing process fails closed; a provably dead owner can be reclaimed conditionally. Scheduled work uses `sync run`, stays serial, and preserves committed coverage checkpoints when interrupted.

`sync metrics` imports longitudinal metrics Garmin already computed: VO2 max for the requested range in one request, daily training-readiness scores for at most the most recent 14 days, and current race predictions in the response. VO2 max and readiness are stored as Vitals observations, so repeated runs update rather than duplicate. Race predictions are reported but not stored.

## Updates and sync state

Activities use `garmin:activity:<activity-id>` as their source key. Daily observations use a metric and date key. Weight uses Garmin's sample ID when available. Repeated imports update Garmin-owned fields, preserve local notes, and do not replace manual records.

Each dataset gets a dated entry in `sync_attempts`. The CLI reports an `outcomes` map separately from record counts:

| Outcome | Evidence |
| --- | --- |
| `complete` | The endpoint returned at least one usable record and no records failed. |
| `empty` | The endpoint returned no usable records and none failed. This can include skipped missing measurements. |
| `partial` | At least one usable record was handled and another failed. |
| `failed` | The endpoint failed or no usable record was handled and a record failed. |
| `unattempted` | The dataset request was not sent after an earlier endpoint failure. |

Only `complete` and `empty` windows count as successfully queried. `getSyncFreshness` reports an explicit `covered` flag for the requested range; `status` describes the latest attempt, not the whole range. Incremental sync starts early enough to revisit the first gap and keep the normal overlap and lookback, and it splits any long uncovered range into bounded 90-day requests. A later disjoint success does not hide an earlier failed, unattempted, or unqueried range. A history job retries a window, but after three failed attempts it advances so later windows can import; the unresolved gap stays visible for `sync backfill`. Legacy end dates are not coverage evidence: explicitly backfill historical dates you want covered. A restart can safely repeat the same range because domain records use idempotent upserts.

Each import command prints counts for imported, updated, unchanged, skipped, and failed records. An import command exits with a non-zero status when it reports an issue. The importer processes requests in sequence and relies on the Garmin client's retry behavior for transient errors.

## Limitations

The importer uses the current Garmin response types and tested fixtures. It does not make live Garmin requests during tests. Confirm response field behavior against an account before relying on production imports, especially weight range summaries and device-dependent sleep or HRV data. Garmin can return no data for a date when a device did not record a measurement. Footon records successful requests, not proof of device coverage or upstream completeness. The five datasets still share one date range per run; history imports query each dataset per uncovered window in sequence, so a long history makes many requests even though each one is bounded.
