import { createServer } from "node:net";
import { expect, it, vi } from "vitest";
import prisma from "../../src/lib/prisma.js";

vi.mock("../../src/app.js", async () => {
  const { default: express } = await import("express");
  return { default: express() };
});
vi.mock("../../src/lib/prisma.js", () => ({
  default: { $connect: vi.fn().mockResolvedValue(undefined), $disconnect: vi.fn().mockResolvedValue(undefined) },
}));

it("reports an occupied port as startup failure and disconnects without announcing readiness", async () => {
  const blocker = createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, resolve);
  });
  const address = blocker.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP port");
  const previousExitCode = process.exitCode;
  vi.stubEnv("PORT", String(address.port));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  try {
    await import("../../src/server.js");
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(prisma.$connect).toHaveBeenCalledOnce();
    expect(prisma.$disconnect).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith("Server startup failed; check the database connection and listen port");
    expect(log.mock.calls.flat()).not.toContain(`Kamachi Silks API running on port ${address.port}`);
  } finally {
    process.exitCode = previousExitCode;
    log.mockRestore();
    error.mockRestore();
    vi.unstubAllEnvs();
    await new Promise<void>((resolve, reject) => blocker.close((err) => err ? reject(err) : resolve()));
  }
});
