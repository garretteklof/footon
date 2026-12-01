# @footon/mcp

This local stdio application composes the same Fuel, Blocks, Vitals, and Storage APIs as the Footon CLI. It owns transport, tool registration, and trusted-sender authorization. It does not initialize SQLite, apply migrations, or seed athletes.

Build the workspace first. Configure the gateway to run `bun --no-env-file /absolute/path/to/footon/mcp/src/index.ts` as the Footon user. From the repository root, `bun run mcp` is a convenience launcher; protocol messages go to stdout, diagnostics to stderr. Set the effective `FOOTON_HOME` (and `FOOTON_DB_PATH` if used) to match the CLI. See the [root README](../README.md) for state paths and provider setup. FDC and Final Surge credentials are optional; tools requiring them report missing configuration when called.

Provision the athlete with `footon athlete add`, then use `footon athlete identity add --athlete ID --sender NUMBER` to map a verified BlueBubbles number. The trusted gateway must attach `com.hermarium/trusted-sender` in MCP `_meta` from verified direct-message context, not from model or user input. Private tool requests accept only mapped BlueBubbles direct-message senders, even with one athlete. Missing, unknown, and group identities are refused. Keep the process on a trusted local stdio connection; Footon does not independently authenticate the transport's metadata. USDA catalog lookups do not access private records.

## Tools

| Tool | Purpose |
| --- | --- |
| `search_foods` | Search USDA foods. |
| `get_food_nutrients` | Get nutrient values per 100 g. |
| `log_food` | Store food, quantity, time, and nutrient snapshot. |
| `update_entry` | Edit an owned food record. |
| `delete_entry` | Delete an owned food record. |
| `daily_nutrition_summary` | Return entries and totals for a local day. |
| `getWeeklyTrainingPlan` | Return the current Monday-to-Sunday plan. |
| `getUpcomingWorkouts` | Return workouts for up to 90 days. |
| `getWorkoutForDate` | Return workouts for a local date. |
| `refreshTrainingPlan` | Refresh the current and next training weeks. |
| `get_athlete_profile` | Read background, preferences, goals, PRs, and target races; returns `null` when not recorded. |
| `get_completed_activities` | List summaries for up to 90 inclusive local dates; optional activity type and at most 100 rows. Narrow a truncated range. |
| `get_weekly_training_summary` | Summarize completed runs for the local Monday–Sunday week containing `weekOf` (defaults to today) and show Garmin activity query coverage. |
| `get_activity_detail` | Return one activity with Garmin laps, heart-rate and power zone times, and weather; latest activity when `activityId` is omitted, laps capped at 200, `detail` null until enrichment runs. |
| `get_training_metrics` | Latest imported Garmin VO2 max and training-readiness scores with observation dates. |
| `record_observation` | Record a manual Vitals observation for the trusted sender. |
| `get_observations` | Return Vitals observations for a local-date range. |
| `get_vitals_summary` | Return Vitals means, changes, sample counts, and data sufficiency. |

The new training reads are local-only. Weekly totals count recorded runs, including manual ones; distance and moving time are partial totals with counts, and are `null` when entirely unknown. Garmin freshness shows the latest overlapping window's status, the last actual request timestamp in the week, and dates not covered by a successful query. Missing coverage (including future dates) is not evidence of rest, and queried dates are not proof that every activity reached Garmin. Activity detail exists only for activities the CLI has enriched; request time is not part of these tools. The summary does not match workouts to a plan, and nothing here scores readiness beyond the Garmin values that were imported.

The Vitals tools resolve the user from the trusted sender. They do not accept user IDs, source names, or source keys. Provider imports use the Vitals package directly, outside MCP.

Tests use isolated SQLite databases and synthetic provider data. Only the Fuel package has an opt-in live USDA test; the MCP tests do not use real credentials.
