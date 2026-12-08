import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { randomUUID } from "node:crypto";
import { TEST_DATABASE_NAME } from "./database-safety.js";

export async function assertConnectedToTestDatabase(prisma: PrismaClient): Promise<void> {
  const rows = await prisma.$queryRaw<Array<{ database_name: string }>>`
    SELECT current_database() AS database_name
  `;
  if (rows[0]?.database_name !== TEST_DATABASE_NAME) {
    throw new Error(`Refusing database operation outside ${TEST_DATABASE_NAME}`);
  }
}

export async function createTestUser(
  prisma: PrismaClient,
  role: "ADMIN" | "STAFF",
): Promise<{ id: string; name: string; email: string; password: string; role: "ADMIN" | "STAFF" }> {
  await assertConnectedToTestDatabase(prisma);
  const bcrypt = await import("bcrypt");
  const suffix = randomUUID();
  const password = `Test-${randomUUID()}-Password`;
  const name = `Automated ${role} ${suffix}`;
  const email = `test-${role.toLowerCase()}-${suffix}@example.invalid`;
  const user = await prisma.user.create({
    data: {
      name,
      email,
      passwordHash: await bcrypt.hash(password, 4),
      role,
      isActive: true,
    },
    select: { id: true },
  });
  return { id: user.id, name, email, password, role };
}

export async function cleanupTestUsers(prisma: PrismaClient, userIds: readonly string[]): Promise<void> {
  if (userIds.length === 0) return;
  await assertConnectedToTestDatabase(prisma);
  await prisma.user.deleteMany({ where: { id: { in: [...userIds] } } });
}
