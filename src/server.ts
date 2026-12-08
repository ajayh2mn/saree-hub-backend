import "dotenv/config";
import app from "./app.js";
import prisma from "./lib/prisma.js";

const PORT = Number(process.env.PORT) || 5000;

async function startServer() {
  try {
    await prisma.$connect();
    console.log("PostgreSQL connected successfully");

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
      const listener = app.listen(PORT, (error?: Error) => {
        if (error) reject(error);
        else resolve(listener);
      });
    });
    console.log(`Kamachi Silks API running on port ${PORT}`);

    let shutdownTask: Promise<void> | undefined;
    const shutdown = (signal: NodeJS.Signals) => {
      if (shutdownTask) return;
      console.log(`Received ${signal}; closing the HTTP server and database connection`);

      shutdownTask = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      })
        .then(() => prisma.$disconnect())
        .then(() => console.log("HTTP server and database connection closed"))
        .catch(() => {
          console.error("Server shutdown failed");
          process.exitCode = 1;
        });
    };

    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
  } catch {
    console.error("Server startup failed; check the database connection and listen port");
    await prisma.$disconnect().catch(() => undefined);
    process.exitCode = 1;
  }
}

void startServer();
