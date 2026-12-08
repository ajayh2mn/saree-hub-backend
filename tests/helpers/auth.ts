import type { PrismaClient } from "../../src/generated/prisma/client.js";
import request from "supertest";
import app from "../../src/app.js";
import { cleanupTestUsers, createTestUser } from "./prisma-test-database.js";

export async function createAuthenticatedUser(
  prisma: PrismaClient,
  role: "ADMIN" | "STAFF",
): Promise<{ id: string; token: string; role: "ADMIN" | "STAFF" }> {
  const user = await createTestUser(prisma, role);
  const response = await request(app).post("/api/auth/login").send({
    email: user.email,
    password: user.password,
  });
  if (response.status !== 200 || typeof response.body.data?.accessToken !== "string") {
    await cleanupTestUsers(prisma, [user.id]);
    throw new Error(`Test ${role} authentication failed with HTTP ${response.status}`);
  }
  return { id: user.id, token: response.body.data.accessToken as string, role };
}
