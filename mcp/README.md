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
| `get_weekly_training_plan` | Return the current Monday-to-Sunday plan; may refresh the provider when the cache is stale. |
| `get_upcoming_workouts` | Return workouts for up to 90 days; may refresh the provider when the cache is stale. |
| `get_workout_for_date` | Return workouts for a local date; a historical date is fetched only for that date. |
| `refresh_training_plan` | Refresh the current and next training weeks; this may contact the provider. |
| `get_athlete_profile` | Read background, preferences, goals, PRs, and target races; returns `null` when not recorded. |
| `get_completed_activities` | List summaries for up to 90 inclusive local dates; optional activity type and at most 100 rows. Narrow a truncated range. |
| `get_weekly_training_summary` | Summarize completed runs for the local Monday–Sunday week containing `weekOf` (defaults to today) and show Garmin activity query coverage. |
| `get_activity_detail` | Return one activity with Garmin laps, heart-rate and power zone times, and weather; latest activity when `activityId` is omitted, laps capped at 200, `detail` null until enrichment runs. |
| `get_training_metrics` | Latest imported Garmin VO2 max and training-readiness scores with observation dates. |
| `get_training_trends` | Read running volume, rolling windows, separate intensity schemes, available physiology baselines, and Garmin activity-query coverage for up to 366 requested dates. |
| `analyze_workout` | Analyze a stored run; pattern inference is limited evidence, unknown detail stays unknown, and returned segments are capped at 20 with truncation metadata. |
| `find_similar_workouts` | Rank prior same-source runs by distance, terrain, and inferred split shape; at most 10 matches, with pace shown as an outcome rather than a ranking input. |
| `compare_workouts` | Return signed descriptive differences and comparability context for two owned runs; later references remain descriptive and lap sequences are omitted. |
| `record_observation` | Record a manual Vitals observation for the trusted sender. |
| `get_observations` | Return Vitals observations for a local-date range, capped at 1000 rows with a truncation flag. |
| `get_vitals_summary` | Return per-source means, changes, sample days, and data sufficiency; sources are not pooled. |

The new training reads are local-only. Weekly totals count recorded runs, including manual ones; distance and moving time are partial totals with counts, and are `null` when entirely unknown. The weekly summary returns the same `garmin` coverage object as the CLI. Garmin freshness includes an explicit `covered` flag over the requested range; `status` is the latest attempt, not proof of coverage. Missing coverage (including future dates) is not evidence of rest, and queried dates are not proof that every activity reached Garmin. Activity detail exists only for activities the CLI has enriched; request time is not part of these tools. The summary does not match workouts to a plan, and nothing here scores readiness beyond the Garmin values that were imported.

The Vitals tools resolve the user from the trusted sender. They do not accept user IDs, source names, or source keys. Provider imports use the Vitals package directly, outside MCP. `get_training_metrics` returns only Garmin-sourced VO2 max and training-readiness values; manual observations cannot satisfy those slots.

Example tool arguments:

```json
{"name":"get_training_trends","arguments":{"startDate":"2026-11-01","endDate":"2026-11-30","bucket":"week"}}
{"name":"analyze_workout","arguments":{"activityId":"<activity-uuid>"}}
{"name":"find_similar_workouts","arguments":{"activityId":"<activity-uuid>","limit":5}}
{"name":"compare_workouts","arguments":{"activityId":"<target-uuid>","againstId":"<reference-uuid>"}}
```

Training intelligence tools are read-only local calculations and do not contact Garmin, retrieve a plan, or write cached results. Trends defaults to the 28 dates ending yesterday; date/query coverage is not proof of complete training, and empty activity history is not a rest-day signal. Missing/corrupt split details and sparse observations remain unavailable; workout labels are constrained inferences, not intent or coaching. Similarity excludes the target day and returns no more than 10 matches. Comparisons are descriptive, not causal. MCP caps intensity schemes at five per axis and inferred analysis segments at 20 while retaining full scheme/segment counts and truncation flags.

Tests use isolated SQLite databases and synthetic provider data. Only the Fuel package has an opt-in live USDA test; the MCP tests do not use real credentials.
