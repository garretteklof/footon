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
