import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";

dotenv.config({ path: ".env.test", override: true, quiet: true });
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL is required; refusing to use DATABASE_URL");

let parsedUrl;
try {
  parsedUrl = new URL(testDatabaseUrl);
} catch {
  throw new Error("TEST_DATABASE_URL must be a valid PostgreSQL URL");
}
if (!["postgres:", "postgresql:"].includes(parsedUrl.protocol)
  || decodeURIComponent(parsedUrl.pathname.slice(1)) !== "sareehub_test") {
  throw new Error("TEST_DATABASE_URL must target the dedicated sareehub_test database");
}
process.env.DATABASE_URL = testDatabaseUrl;

const client = new pg.Client({ connectionString: testDatabaseUrl });
await client.connect();
try {
  const result = await client.query("SELECT current_database() AS database_name");
  if (result.rows[0]?.database_name !== "sareehub_test") {
    throw new Error("Refusing migration: connected database is not sareehub_test");
  }
} finally {
  await client.end();
}

const prismaCliPath = fileURLToPath(new URL("../node_modules/prisma/build/index.js", import.meta.url));
const result = spawnSync(process.execPath, [prismaCliPath, "migrate", "deploy"], {
  stdio: "inherit",
  env: process.env,
});
if (result.error) throw result.error;
if (result.status !== 0) process.exitCode = result.status ?? 1;
