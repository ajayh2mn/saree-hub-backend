import "dotenv/config";
import { defineConfig } from "prisma/config";

const command = process.argv.slice(2).find((argument) => !argument.startsWith("-"));
const schemaOnlyCommands = new Set(["generate", "validate", "format"]);
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl && !schemaOnlyCommands.has(command ?? "")) {
  throw new Error("DATABASE_URL is required for Prisma database commands");
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    // Schema-only commands do not connect to a database. Never use this fallback
    // for a command that can inspect or mutate database state.
    url: databaseUrl ?? "postgresql://placeholder:placeholder@localhost:5432/sareehub?schema=public",
  },
});
