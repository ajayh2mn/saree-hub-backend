import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import type { InspectionOutcome, InventoryTracking, PieceStatus, Prisma, StockMovementType } from "../../src/generated/prisma/client.js";
import prisma from "../../src/lib/prisma.js";
import {
  addBulkInventory,
  addInventoryUnits,
  changeInventoryUnitStatus,
  deductBulkStock,
  getBulkInventory,
  getInventoryUnitStatusHistory,
} from "../../src/services/inventory.service.js";
import { createAuthenticatedUser } from "../helpers/auth.js";
import { assertConnectedToTestDatabase, cleanupTestUsers } from "../helpers/prisma-test-database.js";

const suffix = randomUUID().replaceAll("-", "");
const categoryId = randomUUID();
const varietyId = randomUUID();
const productIds: string[] = [];
const userIds: string[] = [];
const reason = "Inventory integration test";
let staff: Awaited<ReturnType<typeof createAuthenticatedUser>>;
let admin: Awaited<ReturnType<typeof createAuthenticatedUser>>;
let uniqueProductId: string;

async function createProduct(inventoryTracking: InventoryTracking, isActive = true) {
  const product = await prisma.product.create({
    data: {
      productCode: `IT-${randomUUID()}`,
      name: "Synthetic inventory product",
      categoryId,
      varietyId,
      defaultSellingPrice: "200.00",
      costPrice: "100.00",
      inventoryTracking,
      isActive,
    },
  });
  productIds.push(product.id);
  return product;
}

function seedUnit(status: PieceStatus) {
  return prisma.inventoryUnit.create({
    data: { productId: uniqueProductId, pieceCode: `IT-${randomUUID()}`, status },
  });
}

function change(inventoryUnitId: string, toStatus: PieceStatus, inspectionOutcome?: InspectionOutcome) {
  return changeInventoryUnitStatus({
    inventoryUnitId,
    toStatus,
    inspectionOutcome,
    reason: `  ${reason}  `,
    performedByUserId: staff.id,
  });
}

async function readUnitState(inventoryUnitId: string) {
  const where = { inventoryUnitId };
  const [unit, history, movements] = await Promise.all([
    prisma.inventoryUnit.findUniqueOrThrow({ where: { id: inventoryUnitId } }),
    prisma.inventoryUnitStatusHistory.findMany({ where, orderBy: { id: "asc" } }),
    prisma.stockMovement.findMany({ where, orderBy: { id: "asc" } }),
  ]);
  return { unit, history, movements };
}

async function readStock(productId: string) {
  const where = { productId };
  const [units, batches, movements, counter] = await Promise.all([
    prisma.inventoryUnit.findMany({ where, orderBy: { id: "asc" } }),
    prisma.stockBatch.findMany({ where, orderBy: { id: "asc" } }),
    prisma.stockMovement.findMany({ where, orderBy: { id: "asc" } }),
    prisma.pieceCodeCounter.findUnique({ where }),
  ]);
  return { units, batches, movements, counter };
}

const emptyStock = { units: [], batches: [], movements: [], counter: null };

beforeAll(async () => {
  await assertConnectedToTestDatabase(prisma);
  await prisma.category.create({
    data: { id: categoryId, code: `C${suffix.slice(0, 8)}`, name: `Inventory ${suffix}` },
  });
  await prisma.variety.create({
    data: { id: varietyId, categoryId, code: `V${suffix.slice(0, 8)}`, name: `Inventory ${suffix}` },
  });
  staff = await createAuthenticatedUser(prisma, "STAFF");
  userIds.push(staff.id);
  admin = await createAuthenticatedUser(prisma, "ADMIN");
  userIds.push(admin.id);
  uniqueProductId = (await createProduct("UNIQUE_PIECE")).id;
});

afterAll(async () => {
  await assertConnectedToTestDatabase(prisma);
  const productId = { in: productIds };
  await prisma.$transaction([
    prisma.inventoryUnitStatusHistory.deleteMany({ where: { inventoryUnit: { productId } } }),
    prisma.stockMovement.deleteMany({ where: { productId } }),
    prisma.inventoryUnit.deleteMany({ where: { productId } }),
    prisma.stockBatch.deleteMany({ where: { productId } }),
    prisma.pieceCodeCounter.deleteMany({ where: { productId } }),
    prisma.product.deleteMany({ where: { id: productId } }),
    prisma.variety.deleteMany({ where: { id: varietyId } }),
    prisma.category.deleteMany({ where: { id: categoryId } }),
  ]);
  await cleanupTestUsers(prisma, userIds);
});

const statuses: PieceStatus[] = ["AVAILABLE", "RESERVED", "SOLD", "RETURNED", "DAMAGED"];
type Transition = { to: PieceStatus; outcome?: InspectionOutcome; movement?: StockMovementType };
const allowed: Record<PieceStatus, Transition[]> = {
  AVAILABLE: [{ to: "RESERVED" }, { to: "SOLD", movement: "SALE" }, { to: "DAMAGED", movement: "DAMAGE" }],
  RESERVED: [{ to: "AVAILABLE" }, { to: "SOLD", movement: "SALE" }],
  SOLD: [{ to: "RETURNED", movement: "SALE_RETURN" }],
  RETURNED: [{ to: "AVAILABLE", outcome: "PASS" }, { to: "DAMAGED", outcome: "FAIL", movement: "DAMAGE" }],
  DAMAGED: [],
};
const transitionMatrix = statuses.flatMap((from) => statuses.map((to) => ({
  from,
  to,
  rule: allowed[from].find((entry) => entry.to === to),
})));

describe("inventory status transitions", () => {
  it.each(transitionMatrix)("$from → $to", async ({ from, to, rule }) => {
    const unit = await seedUnit(from);
    if (!rule) {
      const before = await readUnitState(unit.id);
      await expect(change(unit.id, to)).rejects.toMatchObject({
        name: "InventoryUnitStatusError",
        statusCode: 409,
        message: `Transition from ${from} to ${to} is not allowed`,
      });
      expect(await readUnitState(unit.id)).toStrictEqual(before);
      return;
    }

    const result = await change(unit.id, to, rule.outcome);
    const state = await readUnitState(unit.id);
    expect(result.inventoryUnit).toMatchObject({ id: unit.id, productId: unit.productId, status: to });
    expect(state.unit.status).toBe(to);
    expect(state.history).toEqual([{
      ...result.statusChange,
      id: expect.any(String),
      createdAt: expect.any(Date),
      inventoryUnitId: unit.id,
      fromStatus: from,
      toStatus: to,
      performedByUserId: staff.id,
      reason,
      inspectionOutcome: rule.outcome ?? null,
    }]);
    expect(result.statusChange).toMatchObject({
      fromStatus: from, toStatus: to, performedByUserId: staff.id, reason, inspectionOutcome: rule.outcome ?? null,
    });
    expect(state.movements).toEqual(rule.movement ? [{
      id: expect.any(String),
      createdAt: expect.any(Date),
      inventoryUnitId: unit.id,
      productId: unit.productId,
      movementType: rule.movement,
      quantity: 1,
      reference: unit.pieceCode,
      notes: reason,
    }] : []);
  });

  const inspectionRejections: {
    from: PieceStatus; to: PieceStatus; outcome?: InspectionOutcome; message: string;
  }[] = [
    { from: "RETURNED", to: "AVAILABLE", message: "requires inspection outcome PASS" },
    { from: "RETURNED", to: "AVAILABLE", outcome: "FAIL", message: "requires inspection outcome PASS" },
    { from: "RETURNED", to: "DAMAGED", message: "requires inspection outcome FAIL" },
    { from: "RETURNED", to: "DAMAGED", outcome: "PASS", message: "requires inspection outcome FAIL" },
  ];
  const outcomes: InspectionOutcome[] = ["PASS", "FAIL"];
  for (const from of statuses) {
    if (from === "RETURNED") continue;
    for (const { to } of allowed[from]) {
      for (const outcome of outcomes) {
        inspectionRejections.push({
          from, to, outcome, message: "Inspection outcome is only valid for transitions from RETURNED",
        });
      }
    }
  }

  it.each(inspectionRejections)(
    "rejects inspection $outcome on $from → $to when the outcome is inapplicable or incorrect",
    async ({ from, to, outcome, message }) => {
      const unit = await seedUnit(from);
      const before = await readUnitState(unit.id);
      await expect(change(unit.id, to, outcome)).rejects.toMatchObject({
        name: "InventoryUnitStatusError", statusCode: 400, message: expect.stringContaining(message),
      });
      expect(await readUnitState(unit.id)).toStrictEqual(before);
    },
  );

  it("rolls back the status update when history creation fails its employee foreign key", async () => {
    const unit = await seedUnit("AVAILABLE");
    const before = await readUnitState(unit.id);
    await expect(changeInventoryUnitStatus({
      inventoryUnitId: unit.id,
      toStatus: "SOLD",
      reason,
      performedByUserId: randomUUID(),
    })).rejects.toMatchObject({ code: "P2003" });
    expect(await readUnitState(unit.id)).toStrictEqual(before);
  });

  it("rolls back the status and inserted history when the movement foreign key fails", async () => {
    const unit = await seedUnit("AVAILABLE");
    const before = await readUnitState(unit.id);
    const missingProductId = randomUUID();
    const transact = prisma.$transaction.bind(prisma);
    const transactionSpy = vi.spyOn(prisma, "$transaction").mockImplementationOnce((run, options) =>
      transact((tx) => run(new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== "stockMovement") return Reflect.get(target, key, receiver);
          // Keep the real transaction and insert, but make this fixture's movement fail its product FK.
          return {
            async create(args: { data: Prisma.StockMovementUncheckedCreateInput }) {
              expect(args.data).toMatchObject({ inventoryUnitId: unit.id, productId: unit.productId });
              expect(await tx.inventoryUnit.findUniqueOrThrow({ where: { id: unit.id } }))
                .toMatchObject({ status: "SOLD" });
              expect(await tx.inventoryUnitStatusHistory.count({ where: { inventoryUnitId: unit.id } })).toBe(1);
              return tx.stockMovement.create({ data: { ...args.data, productId: missingProductId } });
            },
          };
        },
      })), options),
    );
    try {
      await expect(change(unit.id, "SOLD")).rejects.toMatchObject({
        code: "P2003", message: expect.stringContaining("stock_movements_productId_fkey"),
      });
    } finally {
      transactionSpy.mockRestore();
    }
    expect(await readUnitState(unit.id)).toStrictEqual(before);
  });

  it("returns 404 for nonexistent units in both status operations", async () => {
    const id = randomUUID();
    const error = { name: "InventoryUnitStatusError", statusCode: 404, message: "Inventory unit not found" };
    await expect(change(id, "SOLD")).rejects.toMatchObject(error);
    await expect(getInventoryUnitStatusHistory(id, 1, 10)).rejects.toMatchObject(error);
  });

  it("persists one status, history record and movement when sale and damage compete", async () => {
    const unit = await seedUnit("AVAILABLE");
    const results = await Promise.allSettled([change(unit.id, "SOLD"), change(unit.id, "DAMAGED")]);
    const successes = results.filter((result) => result.status === "fulfilled");
    const failures = results.filter((result) => result.status === "rejected");
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.reason).toMatchObject({ name: "InventoryUnitStatusError", statusCode: 409 });

    const winner = successes[0]!.value.inventoryUnit.status;
    const state = await readUnitState(unit.id);
    expect(state.unit.status).toBe(winner);
    expect(state.history).toEqual([expect.objectContaining({
      inventoryUnitId: unit.id, fromStatus: "AVAILABLE", toStatus: winner, performedByUserId: staff.id,
    })]);
    expect(state.movements).toEqual([expect.objectContaining({
      inventoryUnitId: unit.id, productId: unit.productId, reference: unit.pieceCode, quantity: 1,
      movementType: winner === "SOLD" ? "SALE" : "DAMAGE",
    })]);
  });
});

describe("PostgreSQL inventory inspection constraint", () => {
  const allowedRows = [
    ["RETURNED", "AVAILABLE", "PASS"],
    ["RETURNED", "DAMAGED", "FAIL"],
    ["AVAILABLE", "RESERVED", null],
  ] as const;
  const rejectedRows = [
    ["RETURNED", "AVAILABLE", null],
    ["RETURNED", "DAMAGED", null],
    ["RETURNED", "AVAILABLE", "FAIL"],
    ["RETURNED", "DAMAGED", "PASS"],
    ["AVAILABLE", "RESERVED", "PASS"],
    ["AVAILABLE", "SOLD", "FAIL"],
  ] as const;

  function insertHistory(id: string, unitId: string, from: PieceStatus, to: PieceStatus, outcome: InspectionOutcome | null) {
    return prisma.$executeRaw`
      INSERT INTO "inventory_unit_status_history"
        ("id", "inventoryUnitId", "fromStatus", "toStatus", "performedByUserId", "reason", "inspectionOutcome")
      VALUES (${id}::uuid, ${unitId}::uuid, ${from}::"PieceStatus", ${to}::"PieceStatus",
              ${staff.id}::uuid, ${reason}, ${outcome}::"InspectionOutcome")
    `;
  }

  it.each(allowedRows)("accepts %s → %s with %s", async (from, to, outcome) => {
    const unit = await seedUnit(from);
    const id = randomUUID();
    await expect(insertHistory(id, unit.id, from, to, outcome)).resolves.toBe(1);
    expect(await prisma.inventoryUnitStatusHistory.findUniqueOrThrow({ where: { id } })).toMatchObject({
      inventoryUnitId: unit.id, fromStatus: from, toStatus: to, inspectionOutcome: outcome,
    });
  });

  it.each(rejectedRows)("rejects %s → %s with %s", async (from, to, outcome) => {
    const unit = await seedUnit(from);
    const id = randomUUID();
    await expect(insertHistory(id, unit.id, from, to, outcome)).rejects.toMatchObject({
      code: "P2010",
      message: expect.stringContaining("inventory_unit_status_history_inspection_check_corrected"),
    });
    expect(await prisma.inventoryUnitStatusHistory.findUnique({ where: { id } })).toBeNull();
  });
});

describe("inventory status history", () => {
  function getHistory(unitId: string, query = "") {
    return request(app).get(`/api/inventory/units/${unitId}/status-history${query}`)
      .set("Authorization", `Bearer ${staff.token}`);
  }

  it("attributes a status change to the authenticated employee and rejects a supplied actor", async () => {
    const unit = await seedUnit("AVAILABLE");
    const patchStatus = () => request(app).patch(`/api/inventory/units/${unit.id}/status`)
      .set("Authorization", `Bearer ${staff.token}`);
    const before = await readUnitState(unit.id);
    const payload = { status: "SOLD", reason };

    const forged = await patchStatus().send({ ...payload, performedByUserId: randomUUID() });
    expect(forged.status).toBe(400);
    expect(await readUnitState(unit.id)).toStrictEqual(before);

    const accepted = await patchStatus().send(payload);
    expect(accepted.status).toBe(200);
    const { history } = await readUnitState(unit.id);
    expect(history).toEqual([expect.objectContaining({
      inventoryUnitId: unit.id, performedByUserId: staff.id, fromStatus: "AVAILABLE", toStatus: "SOLD", reason,
    })]);
  });

  it("returns ordered default and custom pages with an exact STAFF-safe response shape", async () => {
    const unit = await seedUnit("AVAILABLE");
    const actor = await prisma.user.findUniqueOrThrow({
      where: { id: staff.id }, select: { id: true, name: true, email: true },
    });
    const ids = Array.from({ length: 12 }, () => randomUUID()).sort();
    const [newestId, ...tiedIds] = ids;
    const newest = new Date("2026-01-02T00:00:00Z");
    const tied = new Date("2026-01-01T00:00:00Z");
    const history = {
      inventoryUnitId: unit.id, fromStatus: "AVAILABLE", toStatus: "RESERVED",
      performedByUserId: staff.id, reason,
    } as const;
    await prisma.inventoryUnitStatusHistory.createMany({
      data: ids.map((id) => ({ ...history, id, createdAt: id === newestId ? newest : tied })),
    });
    const ordered = [newestId!, ...tiedIds.reverse()];
    const expectedRecords = ordered.map((id) => ({
      id,
      fromStatus: "AVAILABLE",
      toStatus: "RESERVED",
      reason,
      inspectionOutcome: null,
      createdAt: (id === newestId ? newest : tied).toISOString(),
      performedBy: actor,
    }));

    const defaultPage = await getHistory(unit.id);
    expect(defaultPage.status).toBe(200);
    expect(defaultPage.body.pagination).toStrictEqual({
      totalRecords: 12, currentPage: 1, pageSize: 10, totalPages: 2,
    });
    expect(defaultPage.body.data).toStrictEqual(expectedRecords.slice(0, 10));

    const customPage = await getHistory(unit.id, "?page=2&limit=4");
    expect(customPage.status).toBe(200);
    expect(customPage.body.pagination).toStrictEqual({
      totalRecords: 12, currentPage: 2, pageSize: 4, totalPages: 3,
    });
    expect(customPage.body.data).toStrictEqual(expectedRecords.slice(4, 8));
  });

  it("returns empty history and default pagination for a unit without changes", async () => {
    const unit = await seedUnit("AVAILABLE");
    const response = await getHistory(unit.id);
    expect(response.status).toBe(200);
    expect(response.body.data).toStrictEqual([]);
    expect(response.body.pagination).toStrictEqual({
      totalRecords: 0, currentPage: 1, pageSize: 10, totalPages: 0,
    });
  });
});

describe("unique-piece stock creation", () => {
  it("creates available units and one opening movement per piece with unique concurrent codes", async () => {
    const product = await createProduct("UNIQUE_PIECE");
    const results = await Promise.all([2, 3].map((quantity) => addInventoryUnits({ productId: product.id, quantity })));
    expect(results.map(({ quantityAdded }) => quantityAdded)).toEqual([2, 3]);
    expect(results.map(({ productCode }) => productCode)).toEqual([product.productCode, product.productCode]);
    const stock = await readStock(product.id);
    expect(stock.units).toHaveLength(5);
    expect(stock.units.map(({ id }) => id).sort()).toEqual(results.flatMap(({ units }) => units.map(({ id }) => id)).sort());
    expect(stock.units.map(({ pieceCode }) => pieceCode).sort()).toEqual(
      ["001", "002", "003", "004", "005"].map((sequence) => `${product.productCode}-P${sequence}`),
    );
    expect(stock.units.every(({ status }) => status === "AVAILABLE")).toBe(true);
    expect(stock.batches).toStrictEqual([]);
    expect(stock.movements).toHaveLength(5);
    expect(stock.movements).toEqual(expect.arrayContaining(stock.units.map(({ id }) => expect.objectContaining({
      productId: product.id, inventoryUnitId: id, movementType: "OPENING", quantity: 1, reference: "INITIAL_STOCK",
    }))));
  });

  it("rejects unique-piece creation for a bulk product without writing stock", async () => {
    const product = await createProduct("BULK");
    await expect(addInventoryUnits({ productId: product.id, quantity: 1 }))
      .rejects.toThrow("This product uses bulk inventory tracking");
    expect(await readStock(product.id)).toStrictEqual(emptyStock);
  });

  it("rejects nonexistent and inactive product IDs without writing stock", async () => {
    const inactive = await createProduct("UNIQUE_PIECE", false);
    const missingId = randomUUID();
    await expect(addInventoryUnits({ productId: inactive.id, quantity: 1 }))
      .rejects.toThrow("Product not found or inactive");
    await expect(addInventoryUnits({ productId: missingId, quantity: 1 }))
      .rejects.toMatchObject({ name: "InventoryProductNotFoundError", message: "Product not found" });
    expect(await readStock(inactive.id)).toStrictEqual(emptyStock);
    expect(await readStock(missingId)).toStrictEqual(emptyStock);
  });

  it("rejects a malformed product ID at the request boundary", async () => {
    const response = await request(app).post("/api/inventory/units")
      .set("Authorization", `Bearer ${staff.token}`)
      .send({ productId: "invalid-uuid", quantity: 1 });
    expect(response.status).toBe(400);
    expect(response.body.errors).toHaveProperty("fieldErrors.productId");
  });
});

describe("bulk stock", () => {
  it("increments one existing batch for both concurrent additions and records both purchases", async () => {
    const product = await createProduct("BULK");
    const batch = { productId: product.id, batchCode: "Concurrent additions" };
    await addBulkInventory({ ...batch, quantity: 1 });

    await Promise.all([3, 5].map((quantity) => addBulkInventory({ ...batch, quantity })));

    const stock = await readStock(product.id);
    expect(stock.batches).toEqual([expect.objectContaining({ ...batch, quantity: 9 })]);
    const purchases = stock.movements.sort((first, second) => first.quantity - second.quantity);
    expect(purchases).toEqual([1, 3, 5].map((quantity) => expect.objectContaining({
      productId: product.id, inventoryUnitId: null, movementType: "PURCHASE",
      quantity, reference: batch.batchCode,
    })));
  });

  it("adds to an existing batch, then partially and fully deducts from that batch", async () => {
    const product = await createProduct("BULK");
    const batch = { productId: product.id, batchCode: "Batch A" };
    const otherBatch = { productId: product.id, batchCode: "Batch B" };
    const first = await addBulkInventory({ ...batch, quantity: 5 });
    expect(first).toStrictEqual({
      productCode: product.productCode, batchCode: batch.batchCode, quantityAdded: 5, totalBatchQuantity: 5,
    });
    const originalBatch = await prisma.stockBatch.findUniqueOrThrow({ where: { productId_batchCode: batch } });
    await addBulkInventory({ ...otherBatch, quantity: 9 });
    expect(await addBulkInventory({ ...batch, quantity: 3 })).toMatchObject({
      quantityAdded: 3, totalBatchQuantity: 8,
    });
    expect(await deductBulkStock({ ...batch, quantity: 2 })).toStrictEqual({
      productCode: product.productCode, batchCode: batch.batchCode, quantityDeducted: 2, remainingStock: 6,
    });
    expect(await deductBulkStock({ ...batch, quantity: 6 })).toMatchObject({
      quantityDeducted: 6, remainingStock: 0,
    });

    const stock = await readStock(product.id);
    expect(stock.units).toStrictEqual([]);
    expect(stock.batches).toHaveLength(2);
    expect(stock.batches).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...batch, id: originalBatch.id, quantity: 0 }),
      expect.objectContaining({ ...otherBatch, quantity: 9 }),
    ]));
    expect(await getBulkInventory(product.id)).toMatchObject({ productCode: product.productCode, totalStock: 9 });
    expect(stock.movements).toHaveLength(5);
    const movementFields = { productId: product.id, inventoryUnitId: null };
    expect(stock.movements).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...movementFields, movementType: "PURCHASE", quantity: 5, reference: batch.batchCode }),
      expect.objectContaining({ ...movementFields, movementType: "PURCHASE", quantity: 3, reference: batch.batchCode }),
      expect.objectContaining({ ...movementFields, movementType: "PURCHASE", quantity: 9, reference: otherBatch.batchCode }),
      expect.objectContaining({ ...movementFields, movementType: "SALE", quantity: 2, reference: batch.batchCode }),
      expect.objectContaining({ ...movementFields, movementType: "SALE", quantity: 6, reference: batch.batchCode }),
    ]));
  });

  it("rejects missing batches and insufficient stock without changing batches or movements", async () => {
    const product = await createProduct("BULK");
    const batch = { productId: product.id, batchCode: "Batch A" };
    await addBulkInventory({ ...batch, quantity: 3 });
    await addBulkInventory({ productId: product.id, batchCode: "Batch B", quantity: 10 });
    const before = await readStock(product.id);
    for (const attempt of [{ ...batch, quantity: 4 }, { ...batch, batchCode: "Missing", quantity: 1 }]) {
      await expect(deductBulkStock(attempt)).rejects.toThrow("Batch not found or insufficient stock");
      expect(await readStock(product.id)).toStrictEqual(before);
    }
  });

  it("allows one competing deduction and records only one sale", async () => {
    const product = await createProduct("BULK");
    const batch = { productId: product.id, batchCode: "Batch A" };
    await addBulkInventory({ ...batch, quantity: 5 });
    const before = await readStock(product.id);
    const results = await Promise.allSettled([4, 4].map((quantity) => deductBulkStock({ ...batch, quantity })));
    const successes = results.filter((result) => result.status === "fulfilled");
    const failures = results.filter((result) => result.status === "rejected");
    expect(successes).toHaveLength(1);
    expect(successes[0]!.value).toMatchObject({ quantityDeducted: 4, remainingStock: 1 });
    expect(failures).toHaveLength(1);
    expect(failures[0]!.reason).toMatchObject({ message: "Batch not found or insufficient stock" });

    const stock = await readStock(product.id);
    expect(stock.batches).toEqual([expect.objectContaining({ ...batch, quantity: 1 })]);
    expect(stock.movements).toHaveLength(2);
    expect(stock.movements).toEqual(expect.arrayContaining([
      before.movements[0],
      expect.objectContaining({
        productId: product.id, inventoryUnitId: null, movementType: "SALE", quantity: 4, reference: batch.batchCode,
      }),
    ]));
  });

  it("rejects bulk addition, deduction and reads for a unique-piece product", async () => {
    const product = await createProduct("UNIQUE_PIECE");
    const input = { productId: product.id, batchCode: "Batch A", quantity: 1 };
    await expect(addBulkInventory(input)).rejects.toThrow("This product uses individual piece tracking");
    await expect(deductBulkStock(input)).rejects.toThrow("This product does not use bulk inventory");
    await expect(getBulkInventory(product.id)).rejects.toThrow("This product does not use bulk inventory");
    expect(await readStock(product.id)).toStrictEqual(emptyStock);
  });
});

describe("inventory HTTP contract and access control", () => {
  const base = "/api/inventory";
  const genericError = { success: false, message: "Internal server error" };
  const authRequired = { success: false, message: "Authentication required" };
  const invalidToken = { success: false, message: "Invalid or expired access token" };

  it.each([
    ["post", "/units"],
    ["get", "/products/id/units"],
    ["patch", "/units/id/status"],
    ["get", "/units/id/status-history"],
    ["post", "/bulk"],
    ["get", "/bulk/id"],
    ["post", "/bulk/deduct"],
  ] as const)("requires authentication for %s %s", async (method, path) => {
    await request(app)[method](base + path).expect(401, authRequired);
  });

  it("rejects a JWT with an invalid signature and a correctly signed expired JWT", async () => {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error("Integration JWT secret was not configured");
    const claims = { subject: staff.id, issuer: "sareehub-api", audience: "sareehub-admin" };
    const tokens = [
      jwt.sign({}, randomUUID(), { ...claims, expiresIn: "1h" }),
      jwt.sign({}, secret, { ...claims, expiresIn: -60 }),
    ];
    for (const token of tokens) {
      await request(app).get(`${base}/products/${uniqueProductId}/units`)
        .set("Authorization", `Bearer ${token}`).expect(401, invalidToken);
    }
  });

  it("rejects a valid token after its employee account is deactivated", async () => {
    const account = await createAuthenticatedUser(prisma, "STAFF");
    userIds.push(account.id);
    await prisma.user.update({ where: { id: account.id }, data: { isActive: false } });
    await request(app).get(`${base}/products/${uniqueProductId}/units`)
      .set("Authorization", `Bearer ${account.token}`)
      .expect(401, { success: false, message: "Invalid or inactive account" });
  });

  it.each(["ADMIN", "STAFF"])("allows %s on all seven routes with public response fields", async (role) => {
    const employee = role === "ADMIN" ? admin : staff;
    const auth = `Bearer ${employee.token}`;
    const pieceProduct = await createProduct("UNIQUE_PIECE");
    const bulkProduct = await createProduct("BULK");
    const created = await request(app).post(`${base}/units`).set("Authorization", auth)
      .send({ productId: pieceProduct.id, quantity: 1 }).expect(201);
    const unit = await prisma.inventoryUnit.findFirstOrThrow({ where: { productId: pieceProduct.id } });
    const publicUnit = {
      id: unit.id, pieceCode: unit.pieceCode, barcode: null, status: "AVAILABLE", createdAt: unit.createdAt.toISOString(),
    };
    expect(created.body).toStrictEqual({
      success: true,
      message: "Inventory units added successfully",
      data: {
        productCode: pieceProduct.productCode, quantityAdded: 1,
        units: [{ ...publicUnit, productId: pieceProduct.id, purchaseReceiptItemId: null, updatedAt: unit.updatedAt.toISOString() }],
      },
    });
    await request(app).get(`${base}/products/${pieceProduct.id}/units`).set("Authorization", auth)
      .expect(200, { success: true, message: "Inventory fetched successfully", data: [publicUnit] });

    const changed = await request(app).patch(`${base}/units/${unit.id}/status`).set("Authorization", auth)
      .send({ status: "RESERVED", reason }).expect(200);
    const history = await prisma.inventoryUnitStatusHistory.findFirstOrThrow({ where: { inventoryUnitId: unit.id } });
    const historyFields = {
      id: history.id, fromStatus: "AVAILABLE", toStatus: "RESERVED",
      reason, inspectionOutcome: null, createdAt: history.createdAt.toISOString(),
    };
    expect(changed.body).toStrictEqual({
      success: true,
      message: "Inventory unit status updated successfully",
      data: {
        inventoryUnit: { ...publicUnit, productId: pieceProduct.id, status: "RESERVED" },
        statusChange: { ...historyFields, performedByUserId: employee.id },
      },
    });
    const actor = await prisma.user.findUniqueOrThrow({
      where: { id: employee.id }, select: { id: true, name: true, email: true },
    });
    await request(app).get(`${base}/units/${unit.id}/status-history`).set("Authorization", auth)
      .expect(200, {
        success: true, message: "Inventory unit status history fetched successfully",
        data: [{ ...historyFields, performedBy: actor }],
        pagination: { totalRecords: 1, currentPage: 1, pageSize: 10, totalPages: 1 },
      });

    const batch = { productId: bulkProduct.id, batchCode: "API batch" };
    const bulkFields = { productCode: bulkProduct.productCode, batchCode: batch.batchCode };
    await request(app).post(`${base}/bulk`).set("Authorization", auth).send({ ...batch, quantity: 4 })
      .expect(201, {
        success: true, message: "Bulk inventory added successfully",
        data: { ...bulkFields, totalBatchQuantity: 4, quantityAdded: 4 },
      });
    const inserted = await prisma.stockBatch.findUniqueOrThrow({ where: { productId_batchCode: batch } });
    await request(app).get(`${base}/bulk/${bulkProduct.id}`).set("Authorization", auth)
      .expect(200, {
        success: true, message: "Bulk inventory fetched successfully",
        data: {
          productCode: bulkProduct.productCode, totalStock: 4,
          batches: [{ ...inserted, createdAt: inserted.createdAt.toISOString(), updatedAt: inserted.updatedAt.toISOString() }],
        },
      });
    await request(app).post(`${base}/bulk/deduct`).set("Authorization", auth).send({ ...batch, quantity: 1 })
      .expect(200, {
        success: true, message: "Stock deducted successfully",
        data: { ...bulkFields, quantityDeducted: 1, remainingStock: 3 },
      });
  });

  it.each([
    ["/units", "Invalid inventory data"],
    ["/bulk", "Invalid bulk inventory data"],
    ["/bulk/deduct", "Invalid stock deduction data"],
  ])("rejects invalid %s request bodies with field errors", async (path, message) => {
    const response = await request(app).post(base + path).set("Authorization", `Bearer ${staff.token}`)
      .send({ productId: uniqueProductId, batchCode: "Valid batch", quantity: 0 }).expect(400);
    expect(response.body).toStrictEqual({
      success: false, message, errors: { formErrors: [], fieldErrors: { quantity: [expect.any(String)] } },
    });
  });

  it.each([
    ["invalid-uuid", 400, "Invalid inventory unit ID"],
    [randomUUID(), 404, "Inventory unit not found"],
  ] as const)("returns the current error for unit ID %s on both status routes", async (unitId, status, message) => {
    const auth = `Bearer ${staff.token}`;
    const error = { success: false, message };
    await request(app).patch(`${base}/units/${unitId}/status`).set("Authorization", auth)
      .send({ status: "SOLD", reason }).expect(status, error);
    await request(app).get(`${base}/units/${unitId}/status-history`).set("Authorization", auth).expect(status, error);
  });

  it("rejects invalid status history pagination at the route boundary", async () => {
    const unit = await seedUnit("AVAILABLE");
    const response = await request(app).get(`${base}/units/${unit.id}/status-history?page=0&limit=101`)
      .set("Authorization", `Bearer ${staff.token}`).expect(400);
    expect(response.body).toStrictEqual({
      success: false, message: "Invalid pagination parameters",
      errors: { page: [expect.any(String)], limit: [expect.any(String)] },
    });
  });

  it("rejects invalid status bodies, missing inspection outcomes, and unsupported transitions", async () => {
    const unit = await seedUnit("RETURNED");
    const patch = () => request(app).patch(`${base}/units/${unit.id}/status`)
      .set("Authorization", `Bearer ${staff.token}`);
    const before = await readUnitState(unit.id);
    const malformed = await patch().send({ status: "AVAILABLE", reason, inspectionOutcome: "UNKNOWN" }).expect(400);
    expect(malformed.body).toStrictEqual({
      success: false, message: "Invalid inventory status change", errors: { inspectionOutcome: [expect.any(String)] },
    });
    await patch().send({ status: "AVAILABLE", reason }).expect(400, {
      success: false, message: "Transition from RETURNED to AVAILABLE requires inspection outcome PASS",
    });
    await patch().send({ status: "RESERVED", reason }).expect(409, {
      success: false, message: "Transition from RETURNED to RESERVED is not allowed",
    });
    expect(await readUnitState(unit.id)).toStrictEqual(before);
  });

  it.each(["ADMIN", "STAFF"])("returns a safe 404 for missing products on all five routes for %s", async (role) => {
    const employee = role === "ADMIN" ? admin : staff;
    const auth = `Bearer ${employee.token}`;
    const id = randomUUID();
    const error = { success: false, message: "Product not found" };

    await request(app).get(`${base}/products/${id}/units`).set("Authorization", auth)
      .expect(404, error);
    await request(app).get(`${base}/bulk/${id}`).set("Authorization", auth).expect(404, error);
    await request(app).post(`${base}/units`).set("Authorization", auth)
      .send({ productId: id, quantity: 1 }).expect(404, error);
    for (const path of ["/bulk", "/bulk/deduct"]) {
      await request(app).post(base + path).set("Authorization", auth)
        .send({ productId: id, batchCode: "Missing product", quantity: 1 }).expect(404, error);
    }
    expect(await readStock(id)).toStrictEqual(emptyStock);
  });

  it("rejects malformed product IDs on all five routes before inventory database work", async () => {
    const auth = `Bearer ${staff.token}`;
    const id = "invalid-uuid";
    const error = { success: false, message: "Invalid product ID" };
    const lookup = vi.spyOn(prisma.product, "findUnique");
    const transaction = vi.spyOn(prisma, "$transaction");

    try {
      await request(app).get(`${base}/products/${id}/units`).set("Authorization", auth).expect(400, error);
      await request(app).get(`${base}/bulk/${id}`).set("Authorization", auth).expect(400, error);
      for (const [path, message] of [
        ["/units", "Invalid inventory data"],
        ["/bulk", "Invalid bulk inventory data"],
        ["/bulk/deduct", "Invalid stock deduction data"],
      ]) {
        const response = await request(app).post(base + path).set("Authorization", auth)
          .send({ productId: id, batchCode: "Valid batch", quantity: 1 }).expect(400);
        expect(response.body).toStrictEqual({
          success: false, message, errors: { formErrors: [], fieldErrors: { productId: [expect.any(String)] } },
        });
      }
      expect(lookup).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      transaction.mockRestore();
    }
  });

  it("returns empty collections for existing products without inventory", async () => {
    const auth = `Bearer ${staff.token}`;
    const unique = await createProduct("UNIQUE_PIECE");
    const bulk = await createProduct("BULK");
    await request(app).get(`${base}/products/${unique.id}/units`).set("Authorization", auth)
      .expect(200, { success: true, message: "Inventory fetched successfully", data: [] });
    await request(app).get(`${base}/bulk/${bulk.id}`).set("Authorization", auth)
      .expect(200, {
        success: true, message: "Bulk inventory fetched successfully",
        data: { productCode: bulk.productCode, totalStock: 0, batches: [] },
      });
  });

  it("keeps unexpected product lookup failures generic", async () => {
    const secret = "synthetic-database-credential";
    const lookup = vi.spyOn(prisma.product, "findUnique").mockRejectedValueOnce(new Error(secret));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await request(app).get(`${base}/products/${uniqueProductId}/units`)
        .set("Authorization", `Bearer ${staff.token}`).expect(500, genericError);
      expect(lookup).toHaveBeenCalledOnce();
      expect(log.mock.calls).toEqual([["Unexpected request failure", { statusCode: 500 }]]);
    } finally {
      lookup.mockRestore();
      log.mockRestore();
    }
  });

  it("returns a safe 409 for insufficient bulk stock without creating a movement", async () => {
    const product = await createProduct("BULK");
    const batch = { productId: product.id, batchCode: "Insufficient batch" };
    await addBulkInventory({ ...batch, quantity: 1 });
    const before = await readStock(product.id);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await request(app).post(`${base}/bulk/deduct`).set("Authorization", `Bearer ${staff.token}`)
        .send({ ...batch, quantity: 2 }).expect(409, {
          success: false, message: "Batch not found or insufficient stock",
        });
    } finally {
      log.mockRestore();
    }
    expect(await readStock(product.id)).toStrictEqual(before);
  });
});
