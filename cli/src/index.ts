#!/usr/bin/env -S bun --no-env-file
// Clack styles some labels at import time; Bun treats empty NO_COLOR as unset.
if (process.env.NO_COLOR === "") process.env.NO_COLOR = "1";
const { main } = await import("./terminal");
await main(process.argv.slice(2));

export {};
