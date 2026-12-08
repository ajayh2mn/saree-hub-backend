export const TEST_DATABASE_NAME = "sareehub_test";

export function assertSafeTestDatabaseUrl(value: string | undefined): string {
  if (!value?.trim()) {
    throw new Error("TEST_DATABASE_URL is required; database tests do not use DATABASE_URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("TEST_DATABASE_URL must be a valid PostgreSQL connection URL");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("TEST_DATABASE_URL must use PostgreSQL");
  }

  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (databaseName !== TEST_DATABASE_NAME) {
    throw new Error(`Database tests may only use ${TEST_DATABASE_NAME}`);
  }

  return value;
}
