# @footon/storage

Storage provides the shared SQLite/Drizzle connection, migrations, athlete and adapter identity, local settings, and synchronization coverage. Fuel, Blocks, and Vitals own their domain schemas and persistence operations. Drizzle Kit reads those schemas to generate shared migrations; the Storage runtime does not import the domains or application adapters.

`openStorage()` opens an existing database. It applies foreign-key enforcement, a busy timeout, WAL, and owner-only permissions. `openStorageReadOnly()` opens the file without write access or changing the journal mode. Close the returned connection when finished. `addAthlete` creates an authoritative athlete record; use `selectAthlete` for an explicit ID or single-athlete resolution. Callers do not provision athletes implicitly. See the [root README](../../README.md#state-and-providers) for path precedence and credential storage.

## Migrations and diagnostics

- `footon system init` creates a new database. `footon system migrate` explicitly upgrades an existing one; back up existing data first.
- `footon system doctor` checks SQLite, migration state, configuration, and coverage without changing database contents.
- `bun run --filter @footon/storage db:generate` creates a versioned migration from the domain schemas. Review it before applying it.
- Domain or integration tests can migrate an isolated database with `migrateStorage(path)` or `migrateDatabase(db)`. MCP does not initialize or migrate at startup.

A pre-Drizzle database needs a separate, reviewed migration; it is not provisioned as an empty database. Never put SQLite files, their sidecars, or local settings into version control.
