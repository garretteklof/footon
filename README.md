# Footon

A local Bun application for running history, training plans, nutrition, and physiology. Use the terminal directly, or connect the independent MCP application to a trusted Hermes gateway.

## Install

Requires Bun 1.4.4 or later.

```sh
./scripts/install-cli.sh
footon
```

`scripts/install-cli.sh` installs the dependencies, builds the packages, packs the checkout, and installs the tarball globally with Bun. It then verifies the installed command from a temporary directory, including migrations against a throwaway home. Rerun it after updating the checkout to refresh the installed command. The tarball includes only the CLI and package sources, builds, and migrations, so local state such as `config.local.json`, `settings.json`, and Garmin tokens is never installed. If `~/.bun/bin` is not on `PATH`, add it. `bun link` only registers the package without installing its dependencies, and a bare `bun add -g .` can hardlink ignored files into the global package, so use the installer.

## First run

The guided flow initializes SQLite, creates the first athlete, and offers optional profile and provider setup. Nothing requires a messaging identity, provider credentials, or hand-edited JSON. For shell scripts, use the same commands directly:

```sh
footon system init --json
footon athlete add --id alex --name Alex --timezone America/Chicago --json
footon athlete goal add --description 'Finish a 10K' --json
footon athlete show --json
footon training add --type run --at 2026-10-05T07:15:00-05:00 --duration 1800 --distance 5000 --json
footon training week --week-of 2026-10-05 --json
footon training trends --from 2026-01-01 --to 2026-11-30 --bucket month --json
footon training analyze --id <activity-uuid> --json
footon training similar --id <activity-uuid> --json
footon training compare --id <target-uuid> --against <reference-uuid> --json
footon vitals add --metric fatigue --value 3 --unit score_0_10 --json
footon system doctor --json
```

Run `footon --help` for the command list or `footon <group or command> --help` for command details. Athlete-scoped commands auto-select the sole athlete. With multiple athletes, use `--athlete ID` in scripts or choose in the interactive menu. Dates are athlete-local; use offsets on timestamps and metres, seconds, or the displayed canonical units for measurements. Destructive commands require interactive confirmation or `--yes`. Interactive edits distinguish blank (leave unchanged) from `:clear` (erase) where the prompt offers it.

| Commands | Purpose |
| --- | --- |
| `athlete` | Create and select athletes; manage profiles, goals, personal records, races, and trusted sender mappings. |
| `training` | Record and list completed activities; show one activity's laps, zones, and weather; summarize ranges; inspect running trends, workout structure, similar runs, and signed comparisons. |
| `food` | Search and log USDA foods; correct and summarize local records. Search, new records, and changing a food selection require USDA credentials; existing records and quantity/time corrections do not. |
| `vitals` | Record, correct, list, and summarize observations; imported rows cannot be edited as manual records. |
| `integrations` | Configure and check external accounts; sign in to Garmin, bind an athlete, and inspect capabilities. |
| `sync` | Import recent data or history; enrich activities, import metrics, schedule jobs, and inspect status and coverage. |
| `system` | Initialize local storage, diagnose readiness, or apply migrations explicitly. |

`footon sync import` imports a bounded recent window and enriches a limited batch of activities. It is safe to run manually, but unattended work uses durable per-athlete schedules and a single serial `footon sync run-due` invocation. `footon sync schedule --athlete ID --incremental-minutes 60` opts the athlete into recent imports. History is a finite on-demand backfill and leaves the due queue on completion. `footon sync status` reports schedule state, capabilities, coverage, backlog, and last outcomes without contacting providers. Personal credentials can be probed, but Personal imports remain disabled until identity, endpoint, unit, and provenance compatibility is verified. `scripts/install-systemd-timer.sh` installs one inactive per-home timer; enabling it is a separate explicit command. On upgrades, check for an active legacy `footon-sync.timer`; if present, run `systemctl --user disable --now footon-sync.timer` before enabling the replacement and keep the old unit files for rollback. Existing per-home timers keep using `sync run-due`, and SQLite schedules are unchanged.

## State and providers

Default state directory: `$XDG_DATA_HOME/footon` if `XDG_DATA_HOME` is absolute, otherwise `~/.local/share/footon`. Set `FOOTON_HOME` for a separate installation. `FOOTON_DB_PATH` overrides only the SQLite path; use a separate **home** as well when credentials or tokens must be isolated. A scheduled runner pins both resolved paths from the same invocation; use a distinct `FOOTON_HOME` for another scheduled installation rather than pointing one credential home at multiple databases. CLI and MCP must run as the same OS user with the same effective state paths to share records. `foot.sqlite` is authoritative for athletes, sender mappings, domain data, and provider binding/coverage. No adapters seed users. `settings.json` is optional, written atomically with owner-only permissions, and stores the shared USDA key and per-athlete Final Surge credentials. Garmin tokens use `garmin/<athlete-id>/garmin_tokens.json` under the state directory. Treat all of these files as private. Use a dedicated state directory you own; do not put it in a shared writable directory.

`footon integrations fdc set` and `footon integrations final-surge set` prompt for credentials with masked password/key input. For automation, inject `FOOTON_FDC_API_KEY` or `FOOTON_FINAL_SURGE_EMAIL` and `FOOTON_FINAL_SURGE_PASSWORD` into the process environment; do not pass secrets as arguments. See [Garmin import](packages/sync/README.md) for auth, binding, sync, and dry-run. `footon system doctor` and `footon sync status` are offline by default. Status separates configured credentials from live authentication, query coverage from actual observations, and the last attempt from the last success. Use `footon integrations <fdc|final-surge|garmin> check` for an explicit online check. Garmin history imports use SSO only; the Personal API stays auth/probe-only until its identity, endpoint, unit, and provenance gates are met.

## Architecture

- [`cli/`](cli/) and [`mcp/`](mcp/README.md) are independent adapters over [`@footon/app`](packages/app/), which owns shared workflows, provider capability decisions, and unattended scheduling policy.
- [Storage](packages/storage/README.md) owns SQLite, migrations, athlete identity, sender mappings, and local settings. [Blocks](packages/blocks/README.md) owns training plans, profiles, and completed activities; [Fuel](packages/fuel/README.md) owns food logs and USDA integration; [Vitals](packages/vitals/README.md) owns measurements and trend summaries.
- [Garmin](packages/garmin/README.md) is a standalone Garmin Connect client. [Sync](packages/sync/README.md) uses it to import into Blocks and Vitals and record coverage. Sync has no terminal or Hermes dependency.
- [Nutrition](.agents/skills/nutrition/SKILL.md) and [training](.agents/skills/training/SKILL.md) skills describe the MCP interface for Hermes. The CLI does not read them.

Existing migrated SQLite files can be selected explicitly with `FOOTON_DB_PATH`, after backing them up. Old launcher names, repository-local config, and automatic config-based user creation are not supported. On an existing database, verify athlete and sender mappings before starting MCP and configure credentials with the new commands. The application does not convert or copy old credentials.

## Development

`bun --no-env-file run check` builds the packages, runs workspace typechecks, lint, and tests, including a real terminal onboarding test (Python 3.11+ on a POSIX host). Provider fixtures are offline. The optional live USDA test requires **both** `FOOD_DATA_CENTRAL_LIVE_TEST=1` and `FOOTON_FDC_API_KEY`; leave the opt-in off for normal checks.
