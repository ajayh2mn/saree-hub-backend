import dotenv from "dotenv";
import { createHash } from "node:crypto";
import { mkdirSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";
import { assertSafeTestDatabaseUrl } from "./helpers/database-safety.js";

dotenv.config({ path: ".env.test", override: true, quiet: true });

const testDatabaseUrl = assertSafeTestDatabaseUrl(process.env.TEST_DATABASE_URL);
const testJwtSecret = process.env.TEST_JWT_SECRET;
if (!testJwtSecret || testJwtSecret.length < 32) {
  throw new Error("TEST_JWT_SECRET must be set to a test-only value of at least 32 characters");
}

// Set both before Prisma or application modules can be imported by integration tests.
process.env.DATABASE_URL = testDatabaseUrl;
process.env.JWT_SECRET = testJwtSecret;

const lockSuffix = createHash("sha256").update(process.cwd()).digest("hex").slice(0, 16);
const lockPath = path.join(tmpdir(), `sareehub-test-db-${lockSuffix}.lock`);
try {
  mkdirSync(lockPath);
} catch {
  throw new Error("Another integration test process is using the SareeHub test database; wait for it to finish");
}

let disconnectDatabase: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const { default: prisma } = await import("../src/lib/prisma.js");
  const { assertConnectedToTestDatabase } = await import("./helpers/prisma-test-database.js");
  await prisma.$connect();
  disconnectDatabase = () => prisma.$disconnect();
  await assertConnectedToTestDatabase(prisma);
});

afterAll(async () => {
  try {
    await disconnectDatabase?.();
  } finally {
    rmdirSync(lockPath);
  }
});
