import { afterAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import app from "../../src/app.js";
import prisma from "../../src/lib/prisma.js";
import { createAuthenticatedUser } from "../helpers/auth.js";
import { assertConnectedToTestDatabase, cleanupTestUsers } from "../helpers/prisma-test-database.js";
import "../helpers/prisma7-compatibility.js";

const testUserIds: string[] = [];

afterAll(async () => {
  await cleanupTestUsers(prisma, testUserIds);
});

describe("backend test infrastructure smoke checks", () => {
  it("rejects malformed login JSON without logging synthetic credentials", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await request(app).post("/api/auth/login")
        .set("Authorization", "Bearer synthetic-jwt-marker")
        .set("Content-Type", "application/json")
        .send('{"password":"synthetic-password-marker",')
        .expect(400, { success: false, message: "Malformed JSON" });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("serves the health endpoint through Supertest without opening a permanent listener", async () => {
    const response = await request(app).get("/health");
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
  });

  it("connects only to sareehub_test and authenticates ADMIN and STAFF users", async () => {
    await assertConnectedToTestDatabase(prisma);
    const admin = await createAuthenticatedUser(prisma, "ADMIN");
    testUserIds.push(admin.id);
    const staff = await createAuthenticatedUser(prisma, "STAFF");
    testUserIds.push(staff.id);

    for (const user of [admin, staff]) {
      const response = await request(app)
        .post("/api/auth/me")
        .set("Authorization", `Bearer ${user.token}`);
      expect(response.status).toBe(200);
      expect(response.body.data.role).toBe(user.role);
      expect(response.body.data).not.toHaveProperty("passwordHash");
    }
  });
});
