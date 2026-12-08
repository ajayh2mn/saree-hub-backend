import { describe, expect, it } from "vitest";
import { assertSafeTestDatabaseUrl } from "../helpers/database-safety.js";

describe("test database URL safety", () => {
  it("rejects a missing dedicated test URL without falling back to DATABASE_URL", () => {
    process.env.DATABASE_URL = "postgresql://localhost/sareehub";
    expect(() => assertSafeTestDatabaseUrl(undefined)).toThrow(/TEST_DATABASE_URL is required/);
  });

  it("rejects the development database", () => {
    expect(() => assertSafeTestDatabaseUrl("postgresql://localhost/sareehub"))
      .toThrow(/may only use sareehub_test/);
  });

  it("accepts only the dedicated test database name", () => {
    expect(assertSafeTestDatabaseUrl("postgresql://localhost/sareehub_test?schema=public"))
      .toContain("sareehub_test");
  });
});
