# Footon CLI

Run `footon` in a terminal for the guided menu, or add a command for scriptable use. Help walks the same hierarchy as the menu:

```sh
footon --help
footon athlete --help
footon athlete goal --help
footon athlete goal add --help
```

Group help lists immediate children; command help lists accepted options and an example. Athlete-scoped commands show whose records they use. Application-wide commands such as `init`, `athlete list`, `food search`, and `provider fdc set` do not accept `--athlete`. `doctor --athlete ID` targets the selected athlete's local and supported integration checks; the application-wide `doctor --live fdc` does not take it.

## Athlete profile

```sh
footon athlete show                    # athlete, background, preferences, goals, PRs, races
footon athlete edit --background 'Recreational runner' --preferences 'Mornings; Trails'
footon athlete goal add --description 'Finish a 10K'
footon athlete pr add --event 10K --seconds 3000
footon athlete race add --name 'Spring Classic' --event 10K --date 2026-05-10
```

`athlete show` returns the complete profile with unrecorded values as `null` or empty lists. `athlete edit` also changes `--name` and `--timezone`; blank leaves a value unchanged and `:clear` erases it in the interactive prompts. Goals, personal records, and target races list, add, and remove under `athlete goal`, `athlete pr`, and `athlete race`. Trusted sender mappings stay under `identity` and are separate from these records.

## Training history

Local date ranges are not limited to the provider's sync window; any valid range works.

```sh
footon training list --from 2024-01-01 --to 2026-11-30
footon training list --from 2024-01-01 --to 2026-11-30 --limit 25 --units imperial
footon training list --from 2024-01-01 --to 2026-11-30 --details
footon training summary --from 2020-01-01 --to 2026-12-31
```

`training list` prints an aligned table of local date, activity, distance, moving time, pace, and average heart rate. `--units metric|imperial` switches distance and pace, `--limit` caps the rows shown (default 100), and `--all` returns the whole range. `--details` adds every stored field below the table. `--json` always returns the complete records, so the table options never change machine output. `training summary` aggregates an arbitrary range without listing activities: activity and active-day counts, distance, moving and elapsed time, elevation, per-type counts, average pace, and heart rate.

```sh
footon garmin enrich --limit 10            # fetch laps, zones, and weather for the newest unenriched activities
footon garmin metrics --days 14           # import Garmin VO2 max and training readiness
footon training detail                    # latest activity, with laps, zones, and weather
footon training detail --id <activity> --units imperial
```

`garmin enrich` works through a bounded queue of activities that have no stored detail yet, so rerunning it resumes where it stopped; `--from`/`--to` restrict the queue to a local-date range and `--limit` caps each run at 200. `training detail` reads only local records and says so when the activity has not been enriched.

`garmin sync` runs the incremental import and then one bounded enrichment batch, so recent activities gain detail on the same run and older ones are picked up batch by batch. `--enrich-limit` changes the batch size (default 25, max 200) and `--no-enrich` imports only. If Garmin keeps throttling, the run stops, records a cooldown, and later runs stay quiet until it ends instead of retrying blindly. Only one Garmin command runs per athlete at a time.

For unattended use, install the user timer with the athlete ID and canonical state directory; it does not depend on Hermes running:

```sh
./scripts/install-systemd-timer.sh garrett            # every 30 minutes
./scripts/install-systemd-timer.sh garrett 15min
systemctl --user list-timers footon-sync.timer
journalctl --user -u footon-sync.service -n 20
```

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
