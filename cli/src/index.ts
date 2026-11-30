#!/usr/bin/env -S bun --no-env-file
import { main } from "./terminal";
await main(process.argv.slice(2));
