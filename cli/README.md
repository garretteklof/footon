# Footon CLI

Run `footon` in a terminal for the guided menu, or add a command for scriptable use. Help walks the same hierarchy as the menu:

```sh
footon --help
footon profile --help
footon profile goal --help
footon profile goal add --help
```

Group help lists immediate children; command help lists accepted options and an example. Athlete-scoped commands show whose records they use. Application-wide commands such as `init`, `athlete list`, `food search`, and `provider fdc set` do not accept `--athlete`. `doctor --athlete ID` targets the selected athlete's local and supported integration checks; the application-wide `doctor --live fdc` does not take it.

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
