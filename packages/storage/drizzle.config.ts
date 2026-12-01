import { defineConfig } from "drizzle-kit";
export default defineConfig({
  dialect: "sqlite",
  schema: [
    "../fuel/src/db/schema.ts",
    "../blocks/src/db/schema.ts",
    "../blocks/src/db/refresh-schema.ts",
    "../blocks/src/db/athlete-schema.ts",
    "../vitals/src/db/schema.ts",
    "./src/schema.ts",
    "./src/sync-schema.ts",
    "./src/job-schema.ts",
  ],
  out: "./drizzle",
});
