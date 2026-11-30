# Garmin sync

`@footon/sync` runs the Garmin importer. It uses `@footon/garmin` to read Garmin Connect. It sends activity records to Blocks and daily measurements to Vitals. It does not use MCP.

## Set up

The importer reads user IDs, names, and time zones from the root `config.local.json`. It does not read or print credentials from that file. Set `FOOTON_CONFIG_PATH` to use another file.

The importer uses the shared database at `packages/storage/db/foot.sqlite`. Set `FOOTON_DB_PATH` to use another database. It does not create a database or run migrations. Back up the database, then run `bun run db:migrate` before the first import. Migration `0006_sync-coverage-and-garmin-binding.sql` adds dated import evidence and enforces one Garmin account per Footon athlete.

The Garmin client stores tokens under `~/.garmints` by default. Its token file and directory use owner-only permissions. For more than one configured user, pass a separate `--token-path` for each Garmin account.

## Authenticate

Set `GARMIN_EMAIL` and `GARMIN_PASSWORD` in the process environment. Do not put them in command arguments or source files. Then run:

```sh
bun run garmin:sync -- auth --user <footon-user-id>
```

The command asks for an MFA code when Garmin requires one. It reads from `/dev/tty` if standard input is not interactive and exits with a clear error when no terminal is available. It does not print account credentials or tokens.

## Bind the authenticated account

Before the first import after upgrading, run the command below with the token store belonging to the selected athlete. This fetches the authenticated Garmin profile ID and records it in the shared database. Existing tokens can be used without logging in again. The same binding can be repeated safely; an account already bound to another athlete, or an athlete already bound to a different account, is rejected. Every import, including dry-run, rechecks the binding before requesting datasets.

```sh
bun run garmin:sync -- bind --user <footon-user-id> [--token-path <path>]
```

No binding can be inferred from old imports. Check their attribution separately if a token store may have been mixed up. There is no automatic rebind or historical reassignment.

## Import data

Run a historical backfill with an inclusive date range. Prefer separate, bounded ranges for long histories:

```sh
bun run garmin:sync -- backfill --user <footon-user-id> --from 2026-01-01 --to 2026-10-24
```

Run an incremental sync with a seven-day lookback:

```sh
bun run garmin:sync -- sync --user <footon-user-id>
```

Set a different lookback when needed:

```sh
bun run garmin:sync -- sync --user <footon-user-id> --days 14
```

Add `--dry-run` to a backfill or sync command to read and validate Garmin data without changing the database. Dry-run uses a read-only SQLite connection and an in-memory copy of saved tokens.

For multiple users, specify the account's token path on each command:

```sh
bun run garmin:sync -- sync --user <footon-user-id> --token-path ~/.garmints/account-name
```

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

Only `complete` and `empty` windows count as successfully queried. The `sync_state` cursor reflects the continuous queried span from the earliest recorded window for that dataset. Incremental sync starts early enough to revisit the first gap and keep the normal overlap and lookback. A later disjoint success does not hide an earlier failed, unattempted, or unqueried range. Legacy end dates are not coverage evidence: explicitly backfill historical dates you want covered. A restart can safely repeat the same range because domain records use idempotent upserts.

Each import command prints counts for imported, updated, unchanged, skipped, and failed records. An import command exits with a non-zero status when it reports an issue. The importer processes requests in sequence and relies on the Garmin client's retry behavior for transient errors.

## Limitations

The importer uses the current Garmin response types and tested fixtures. It does not make live Garmin requests during tests. Confirm response field behavior against an account before relying on production imports, especially weight range summaries and device-dependent sleep or HRV data. Garmin can return no data for a date when a device did not record a measurement. Footon records successful requests, not proof of device coverage or upstream completeness. The five datasets still share one date range per run; a long gap can make a subsequent incremental run expensive.
