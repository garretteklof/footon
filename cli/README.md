# Footon CLI

Run `footon` in a terminal for the guided menu, or add a command for scriptable use. Help walks the same hierarchy as the menu:

```sh
footon --help
footon athlete --help
footon athlete goal --help
footon athlete goal add --help
```

Group help lists immediate children; command help lists accepted options and an example. In the menu, search by command or description and use Back to move up one level. Athlete-scoped commands show whose records they use. Application-wide commands such as `system init`, `athlete list`, `food search`, and `integrations fdc set` do not accept `--athlete`. `system doctor` is offline and accepts an optional athlete filter; online checks live under `integrations`.

| Group | Commands |
| --- | --- |
| `athlete` | `add`, `list`, `show`, `edit`, `remove`, `use`, `current`, `clear`; `goal`, `record`, `race`, `identity` each have `list`, `add`, `remove`. |
| `training` | `add`, `list`, `detail`, `summary`, `trends`, `analyze`, `similar`, `compare`, `week`, `plan` |
| `food` | `search`, `log`, `edit`, `remove`, `day` |
| `vitals` | `add`, `edit`, `remove`, `list`, `latest`, `summary` |
| `integrations` | `fdc` and `final-surge`: `set`, `check`, `clear`; `garmin`: `auth`, `bind`, `check`, `probe`, `capabilities`. |
| `sync` | `import`, `backfill`, `enrich`, `metrics`, `schedule`, `run-due`, `status`, `coverage`, `recover-claim` |
| `system` | `init` (new database), `doctor` (read-only), `migrate` (existing database) |

## Athlete profile

```sh
footon athlete show                    # athlete, background, preferences, goals, PRs, races
footon athlete edit --background 'Recreational runner' --preferences 'Mornings; Trails'
footon athlete goal add --description 'Finish a 10K'
footon athlete record add --event 10K --seconds 3000
footon athlete race add --name 'Spring Classic' --event 10K --date 2026-05-10
```

`athlete show` returns the complete profile with unrecorded values as `null` or empty lists. `athlete edit` also changes `--name` and `--timezone`; blank leaves a value unchanged and `:clear` erases it in the interactive prompts. Goals, personal records, and target races list, add, and remove under `athlete goal`, `athlete record`, and `athlete race`. Trusted sender mappings stay under `athlete identity` and are separate from these records.

## Training history

Local date ranges are not limited to the provider's sync window; any valid range works.

```sh
footon training list --from 2024-01-01 --to 2026-11-30
footon training list --from 2024-01-01 --to 2026-11-30 --limit 25 --units imperial
footon training list --from 2024-01-01 --to 2026-11-30 --details
footon training summary --from 2020-01-01 --to 2026-12-31
footon training trends --from 2026-01-01 --to 2026-11-30 --bucket month
footon training analyze --id <activity-uuid>
footon training similar --id <activity-uuid> --limit 5
footon training compare --id <target-uuid> --against <reference-uuid>
```

`training list` prints an aligned table of local date, activity, distance, moving time, pace, and average heart rate. `--units metric|imperial` switches distance and pace, `--limit` caps the rows shown (default 100), and `--all` returns the whole range. `--details` adds every stored field below the table. `--json` always returns the complete records, so the table options never change machine output. `training summary` aggregates an arbitrary range without listing activities: activity and active-day counts, distance, moving and elapsed time, elevation, per-type counts, average pace, and heart rate.

```sh
footon sync enrich --limit 10            # fetch laps, zones, and weather for the newest unenriched activities
footon sync metrics --days 14           # import Garmin VO2 max and training readiness
footon training detail                    # latest activity, with laps, zones, and weather
footon training detail --id <activity> --units imperial
```

`sync enrich` works through a bounded queue of activities that have no stored detail yet, so rerunning it resumes where it stopped; `--from`/`--to` restrict the queue to a local-date range and `--limit` caps each run at 200. Only Garmin-sourced activities with a Garmin activity ID enter the queue; manual activities are never selected. `training detail` reads only local records and says so when the activity has not been enriched.

The four training-intelligence commands are read-only and calculate from stored runs and observations; they never contact Garmin or fetch a plan. `trends` defaults to the 28 dates ending yesterday and accepts an optional week/month bucket; date coverage describes successful Garmin activity queries, not guaranteed complete training, and `covered` states whether the requested range has a gap. `analyze` defaults to the latest run and reports unknown when stored laps cannot support a pattern. `similar` ranks prior same-source runs (default five, maximum twenty), and `compare` reports signed descriptive differences without causal fitness claims. Missing data stays unavailable rather than becoming zero. `--units metric|imperial` changes human-readable distance and pace only; JSON values retain canonical units.

`sync import` runs the incremental import and then one bounded enrichment batch, so recent activities gain detail on the same run and older ones are picked up batch by batch. `--enrich-limit` changes the batch size (default 25, max 200) and `--no-enrich` imports only. If Garmin keeps throttling, the run stops, records a cooldown, and later runs stay quiet until it ends instead of retrying blindly. Only one Garmin command runs per athlete at a time.

Recurring work is opt-in per athlete and lives in SQLite; the systemd timer is one bounded application-level tick, not one unit per athlete. Configure the jobs and history you want, inspect them offline, then install the timer inactive:

```sh
footon sync schedule --athlete alex --incremental-minutes 60 --enrichment-minutes 0 --metrics-minutes 0
footon sync schedule --athlete alex --all          # finite history discovery, not a repeating job
footon sync status --athlete alex --json
footon sync recover-claim --athlete alex          # dead owner PID only; live/uncertain claims are refused
footon sync run-due --json                          # at most eight jobs; eight-minute budget
./scripts/install-systemd-timer.sh --render          # print unit text; no systemd changes
./scripts/install-systemd-timer.sh                   # write user units; stays inactive
```

Only explicitly provided cadence options create or update recurring jobs; omitted options leave existing schedules unchanged, and `0` disables that job. A history-only `--all` or `--from DATE --to DATE` request never opts into recurring work. History is pinned and resumes from coverage; completed history runs again only if you explicitly queue it. Schedule edits are refused while a Garmin operation holds that athlete’s claim; retry after it finishes. `sync run-due` exits nonzero if any job fails; deliberate deferrals remain normal reported outcomes. Installation refuses to point the same credential home at a second database. To enable the generated unit, use the exact command printed by the installer. It runs `sync run-due` without an athlete literal; no service is started or enabled by the installer. On upgrades, check for an active legacy `footon-sync.timer`; if present, run `systemctl --user disable --now footon-sync.timer` before enabling the replacement and keep the old unit files for rollback. Existing per-home timers keep using `sync run-due`. Stored schedules are unchanged.

## Garmin Personal API (read-only)

Create a key once at [Garmin Connect → Personal API Key settings](https://connect.garmin.com/app/settings/personalApiToken): sign in to the intended account, accept Garmin’s terms, choose an expiration, and save the key when it appears. Garmin does not document a CLI key-creation endpoint. Enter the key only in Footon’s hidden prompt; do not pass it as an argument or paste it into chat.

```sh
footon integrations garmin auth --athlete alex --method personal
footon integrations garmin probe --athlete alex --from 2026-11-01 --to 2026-11-07
footon integrations garmin auth --athlete alex --method personal --replace # rotate after browser key creation
```

`integrations garmin auth` offers a method picker in a terminal; use `--method sso` to skip it. Keys are stored separately per athlete in an owner-only `personal-api.key` file next to the SSO token file. A failed key replacement leaves both existing credentials intact. The client obtains and renews bearer tokens using the key; it does not persist those short-lived tokens. An expired or revoked key requires browser-generated replacement.

`integrations garmin probe` reports endpoint status and record counts for up to seven dates. It does not return records or account IDs, create a binding, or write import data. Existing bind, sync, backfill, enrich, and metrics operations still require SSO; `--method personal` fails explicitly rather than falling back. See the [Garmin package compatibility notes](../packages/garmin/README.md#official-garmin-personal-api).

## Active athlete

```sh
footon athlete use alex                 # save Alex as the active athlete
footon athlete use                      # search and select in a terminal
footon athlete current                  # show the saved selection
footon training week --athlete sam      # use Sam for this command only
footon athlete clear                    # reset the selection, not athlete data
```

Athlete-scoped commands use an explicit `--athlete ID`, then the saved active athlete, then the sole athlete. If the saved athlete no longer exists, the preference is shown as stale and ignored. With multiple candidates, select one in the guided menu, save a new active athlete, or use `--athlete ID` for just one command. The CLI preference is local to the state directory and database path; it does not affect Hermes MCP sender mappings or provider credentials.

Use `--json` for machine-readable command results. Human output adapts to the terminal width and omits color when piped or when `NO_COLOR` is set. Use `COLUMNS` to set the width for redirected help or results.
