import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import app from "../../src/app.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import prisma from "../../src/lib/prisma.js";
import { addBulkInventory, addInventoryUnits, deductBulkStock } from "../../src/services/inventory.service.js";
import { createProduct, updateProduct } from "../../src/services/product.service.js";
import * as inventoryLocks from "../../src/lib/lock-inventory-products.js";
import { createPurchaseOrder, updatePurchaseOrderStatus } from "../../src/services/purchase-order.service.js";
import { generatePieceCode, generateProductCode } from "../../src/services/code-generator.service.js";
import { assertConnectedToTestDatabase } from "../helpers/prisma-test-database.js";
import { createAuthenticatedUser } from "../helpers/auth.js";

const suffix = randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
const categoryId = randomUUID();
const varietyId = randomUUID();
const supplierId = randomUUID();
const staffUserIds: string[] = [];
const adminUserIds: string[] = [];
const productIds: string[] = [];
const unitIds: string[] = [];
const purchaseOrderIds: string[] = [];
const purchaseReceiptIds: string[] = [];
const purchaseOrderItemIds: string[] = [];
const categoryCode = `C${suffix}`;
const varietyCode = `V${suffix}`;

let productId: string;
let staffToken: string;
let adminToken: string;
let staffId: string;

async function makePurchaseOrder(quantity: number, itemProductId: string) {
  const order = await createPurchaseOrder({
    supplierId,
    items: [{ productId: itemProductId, orderedQuantity: quantity, unitCost: "700.25" }],
  }, true);
  purchaseOrderIds.push(order.id);
  const itemId = order.items[0]!.id;
  purchaseOrderItemIds.push(itemId);
  return { id: order.id, itemId };
}

async function makeOrderedPurchaseOrder(quantity: number, itemProductId = productId) {
  const order = await makePurchaseOrder(quantity, itemProductId);
  await updatePurchaseOrderStatus(order.id, "ORDERED", true);
  return order;
}

async function makeTrackingProduct(inventoryTracking: "UNIQUE_PIECE" | "BULK") {
  const product = await prisma.product.create({
    data: {
      categoryId, varietyId, name: "Tracking regression", productCode: `TEST-${randomUUID()}`,
      defaultSellingPrice: "100.00", inventoryTracking,
    },
  });
  productIds.push(product.id);
  return product.id;
}

async function postReceipt(orderId: string, itemId: string, key: string) {
  return request(app)
    .post("/api/purchase-receipts")
    .set("Authorization", `Bearer ${staffToken}`)
    .send({
      idempotencyKey: key,
      purchaseOrderId: orderId,
      items: [{ purchaseOrderItemId: itemId, receivedQuantity: 1 }],
    });
}

beforeAll(async () => {
  await assertConnectedToTestDatabase(prisma);

  const category = await prisma.category.create({
    data: { id: categoryId, code: categoryCode, name: `Prisma 7 ${suffix}` },
  });
  await prisma.variety.create({
    data: { id: varietyId, categoryId: category.id, code: varietyCode, name: `Prisma 7 ${suffix}` },
  });
  await prisma.supplier.create({
    data: { id: supplierId, name: `Prisma 7 ${suffix}`, phone: `9${suffix}123456` },
  });

  const [staff, admin] = await Promise.all([
    createAuthenticatedUser(prisma, "STAFF"),
    createAuthenticatedUser(prisma, "ADMIN"),
  ]);
  staffUserIds.push(staff.id);
  adminUserIds.push(admin.id);
  staffId = staff.id;
  staffToken = staff.token;
  adminToken = admin.token;

  const product = await createProduct({
    name: `Prisma 7 product ${suffix}`,
    categoryId,
    varietyId,
    defaultSellingPrice: "1234.50",
    costPrice: "800.25",
    gstRate: "5.00",
    inventoryTracking: "UNIQUE_PIECE",
  }, true);
  productId = product.id;
  productIds.push(productId);
});

afterAll(async () => {
  await assertConnectedToTestDatabase(prisma);
  if (purchaseOrderIds.length) {
    await prisma.purchaseReceiptItem.deleteMany({
      where: { purchaseReceipt: { purchaseOrderId: { in: purchaseOrderIds } } },
    });
    await prisma.purchaseReceipt.deleteMany({ where: { purchaseOrderId: { in: purchaseOrderIds } } });
  }
  const fixtureUnits = productIds.length
    ? await prisma.inventoryUnit.findMany({ where: { productId: { in: productIds } }, select: { id: true } })
    : [];
  const allUnitIds = [...new Set([...unitIds, ...fixtureUnits.map((unit) => unit.id)])];
  if (allUnitIds.length) {
    await prisma.inventoryUnitStatusHistory.deleteMany({ where: { inventoryUnitId: { in: allUnitIds } } });
    await prisma.stockMovement.deleteMany({ where: { inventoryUnitId: { in: allUnitIds } } });
    await prisma.inventoryUnit.deleteMany({ where: { id: { in: allUnitIds } } });
  }
  if (purchaseReceiptIds.length) {
    await prisma.purchaseReceiptItem.deleteMany({ where: { purchaseReceiptId: { in: purchaseReceiptIds } } });
    await prisma.purchaseReceipt.deleteMany({ where: { id: { in: purchaseReceiptIds } } });
  }
  if (purchaseOrderItemIds.length) {
    await prisma.purchaseReceiptItem.deleteMany({ where: { purchaseOrderItemId: { in: purchaseOrderItemIds } } });
    await prisma.purchaseOrderItem.deleteMany({ where: { id: { in: purchaseOrderItemIds } } });
  }
  if (purchaseOrderIds.length) {
    await prisma.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } });
  }
  if (productIds.length) {
    await prisma.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await prisma.stockBatch.deleteMany({ where: { productId: { in: productIds } } });
    await prisma.pieceCodeCounter.deleteMany({ where: { productId: { in: productIds } } });
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
  }
  await prisma.variety.deleteMany({ where: { id: varietyId } });
  await prisma.category.deleteMany({ where: { id: categoryId } });
  await prisma.supplier.deleteMany({ where: { id: supplierId } });
  await prisma.productCodeCounter.deleteMany({ where: { shopPrefix: "KMA", categoryCode, varietyCode } });
  const userIds = [...staffUserIds, ...adminUserIds];
  if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe("inventory tracking and order concurrency regressions", () => {
  const trackingConflict = {
    success: false, message: "Inventory tracking cannot be changed after inventory activity",
  };

  function patchProduct(id: string, body: { inventoryTracking?: "BULK" | "UNIQUE_PIECE"; name?: string }) {
    return request(app).patch(`/api/products/${id}`).set("Authorization", `Bearer ${staffToken}`).send(body);
  }

  it("allows tracking changes before inventory and ordinary edits afterward", async () => {
    const id = await makeTrackingProduct("UNIQUE_PIECE");
    await patchProduct(id, { inventoryTracking: "BULK" }).expect(200);
    await patchProduct(id, { inventoryTracking: "UNIQUE_PIECE" }).expect(200);
    await addInventoryUnits({ productId: id, quantity: 1 });
    const renamed = await patchProduct(id, { name: "Updated display name", inventoryTracking: "UNIQUE_PIECE" })
      .expect(200);
    expect(renamed.body.data).toMatchObject({ name: "Updated display name", inventoryTracking: "UNIQUE_PIECE" });
  });

  it("blocks tracking changes for every piece status and still permits sold pieces to be returned", async () => {
    for (const status of ["AVAILABLE", "RESERVED", "SOLD", "RETURNED", "DAMAGED"] as const) {
      const id = await makeTrackingProduct("UNIQUE_PIECE");
      const unit = await prisma.inventoryUnit.create({
        data: { productId: id, pieceCode: `TEST-${randomUUID()}`, status },
      });
      await patchProduct(id, { inventoryTracking: "BULK" }).expect(409, trackingConflict);
      if (status === "SOLD") {
        await request(app).patch(`/api/inventory/units/${unit.id}/status`)
          .set("Authorization", `Bearer ${staffToken}`)
          .send({ status: "RETURNED", reason: "Synthetic return" }).expect(200);
      }
    }
  });

  it("blocks tracking changes after bulk stock is fully depleted", async () => {
    const id = await makeTrackingProduct("BULK");
    const batch = { productId: id, batchCode: "TRACKING-TEST", quantity: 1 };
    await addBulkInventory(batch);
    await expect(deductBulkStock(batch)).resolves.toMatchObject({ remainingStock: 0 });
    await patchProduct(id, { inventoryTracking: "UNIQUE_PIECE" }).expect(409, trackingConflict);
  });

  it("prevents a tracking change and concurrent stock creation from both succeeding", async () => {
    const id = await makeTrackingProduct("UNIQUE_PIECE");
    const [edit, stock] = await Promise.allSettled([
      updateProduct(id, { inventoryTracking: "BULK" }),
      addInventoryUnits({ productId: id, quantity: 1 }),
    ]);
    const product = await prisma.product.findUniqueOrThrow({ where: { id } });
    const units = await prisma.inventoryUnit.count({ where: { productId: id } });
    const movements = await prisma.stockMovement.count({ where: { productId: id } });
    if (edit.status === "fulfilled") {
      expect(stock).toMatchObject({ status: "rejected", reason: { message: "This product uses bulk inventory tracking" } });
      expect([product.inventoryTracking, units, movements]).toEqual(["BULK", 0, 0]);
    } else {
      expect(edit.reason).toMatchObject({ statusCode: 409, message: trackingConflict.message });
      expect(stock).toMatchObject({ status: "fulfilled" });
      expect([product.inventoryTracking, units, movements]).toEqual(["UNIQUE_PIECE", 1, 1]);
    }
  });

  it("revalidates a receipt after a concurrent tracking change invalidates its snapshot", async () => {
    const id = await makeTrackingProduct("UNIQUE_PIECE");
    const order = await makeOrderedPurchaseOrder(1, id);
    const lock = inventoryLocks.lockInventoryProducts;
    const reachedLock = Promise.withResolvers<void>();
    const continueReceipt = Promise.withResolvers<void>();
    const lockSpy = vi.spyOn(inventoryLocks, "lockInventoryProducts").mockImplementationOnce(async (tx, ids) => {
      reachedLock.resolve();
      await continueReceipt.promise;
      await lock(tx, ids);
    });
    const receipt = postReceipt(order.id, order.itemId, `tracking-receipt-${suffix}`);
    try {
      await Promise.race([
        reachedLock.promise,
        receipt.then(() => { throw new Error("Receipt finished before reaching the product lock"); }),
      ]);
      await patchProduct(id, { inventoryTracking: "BULK" }).expect(200);
      continueReceipt.resolve();
      const response = await receipt;
      expect(response.status).toBe(409);
      expect(response.body.message).toMatch(/^Batch code is required/);
      expect(lockSpy).toHaveBeenCalledTimes(3);
    } finally {
      continueReceipt.resolve();
      await receipt.catch(() => undefined);
      lockSpy.mockRestore();
    }
    expect(await prisma.purchaseReceipt.count({ where: { purchaseOrderId: order.id } })).toBe(0);
    expect(await prisma.stockMovement.count({ where: { productId: id } })).toBe(0);
    expect(await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: order.itemId } }))
      .toMatchObject({ receivedQuantity: 0 });
  });

  it("allows only one competing DRAFT purchase-order decision", async () => {
    const order = await makePurchaseOrder(1, productId);
    const results = await Promise.all(["ORDERED", "CANCELLED"].map((status) =>
      request(app).patch(`/api/purchase-orders/${order.id}/status`)
        .set("Authorization", `Bearer ${adminToken}`).send({ status }),
    ));
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(results.find(({ status }) => status === 409)?.body).toEqual({
      success: false, message: expect.stringMatching(/^Cannot change status/),
    });
    const winner = results.find(({ status }) => status === 200);
    expect(await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: order.id } }))
      .toMatchObject({ status: winner?.body.data.status });
  });
});

describe("Prisma 7 compatibility regressions", () => {
  it("preserves counters, raw SQL types, Decimal values, role security and receipt idempotency", async () => {
    const storedProduct = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
    expect(storedProduct.productCode).toMatch(new RegExp(`^KMA-${categoryCode}-${varietyCode}-\\d{4}$`));
    expect(storedProduct.defaultSellingPrice).toBeInstanceOf(Prisma.Decimal);
    expect(storedProduct.defaultSellingPrice.toFixed(2)).toBe("1234.50");

    const rawResult = await prisma.$queryRaw<Array<{ value: number }>>`SELECT 37::int AS value`;
    expect(rawResult[0]?.value).toBe(37);
    expect(typeof rawResult[0]?.value).toBe("number");

    const counterCodes = await Promise.all(Array.from({ length: 5 }, () =>
      prisma.$transaction((tx) => generateProductCode(tx, categoryCode, varietyCode)),
    ));
    expect(new Set(counterCodes).size).toBe(5);
    expect(counterCodes.map((code) => Number(code.slice(-4))).sort((a, b) => a - b))
      .toEqual([2, 3, 4, 5, 6]);

    const staffProducts = await request(app).get("/api/products").set("Authorization", `Bearer ${staffToken}`);
    const adminProducts = await request(app).get("/api/products").set("Authorization", `Bearer ${adminToken}`);
    const staffProduct = staffProducts.body.data.find((item: { id: string }) => item.id === productId);
    const adminProduct = adminProducts.body.data.find((item: { id: string }) => item.id === productId);
    expect(staffProducts.status).toBe(200);
    expect(staffProduct).not.toHaveProperty("costPrice");
    expect(adminProducts.status).toBe(200);
    expect(adminProduct.costPrice.toString()).toBe("800.25");

    const order = await makeOrderedPurchaseOrder(1);
    const staffOrders = await request(app).get("/api/purchase-orders").set("Authorization", `Bearer ${staffToken}`);
    const adminOrders = await request(app).get("/api/purchase-orders").set("Authorization", `Bearer ${adminToken}`);
    const staffOrder = staffOrders.body.data.find((item: { id: string }) => item.id === order.id);
    const adminOrder = adminOrders.body.data.find((item: { id: string }) => item.id === order.id);
    expect(staffOrder.items[0]).not.toHaveProperty("unitCost");
    expect(staffOrder.items[0].product).not.toHaveProperty("costPrice");
    expect(adminOrder.items[0].unitCost.toString()).toBe("700.25");
    expect(adminOrder.items[0].product.costPrice.toString()).toBe("800.25");

    const forbiddenCreate = await request(app)
      .post("/api/purchase-orders")
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ supplierId, items: [{ productId, orderedQuantity: 1, unitCost: "1.00" }] });
    const forbiddenStatus = await request(app)
      .patch(`/api/purchase-orders/${order.id}/status`)
      .set("Authorization", `Bearer ${staffToken}`)
      .send({ status: "CANCELLED" });
    expect(forbiddenCreate.status).toBe(403);
    expect(forbiddenStatus.status).toBe(403);

    const receiptInputKey = `prisma7-receipt-${suffix}`;
    const firstReceipt = await postReceipt(order.id, order.itemId, receiptInputKey);
    expect(firstReceipt.status).toBe(201);
    purchaseReceiptIds.push(firstReceipt.body.data.id as string);
    expect(JSON.stringify(firstReceipt.body)).not.toContain("unitCost");
    expect(JSON.stringify(firstReceipt.body)).not.toContain("costPrice");

    const duplicateReceipt = await postReceipt(order.id, order.itemId, receiptInputKey);
    expect(duplicateReceipt.status).toBe(200);
    expect(duplicateReceipt.body.data.id).toBe(firstReceipt.body.data.id);
    expect(JSON.stringify(duplicateReceipt.body)).not.toContain("unitCost");
    expect(JSON.stringify(duplicateReceipt.body)).not.toContain("costPrice");

    const firstReceiptUnits = await prisma.inventoryUnit.findMany({
      where: { purchaseReceiptItem: { purchaseReceiptId: firstReceipt.body.data.id as string } },
      select: { id: true, pieceCode: true },
    });
    expect(firstReceiptUnits).toHaveLength(1);
    unitIds.push(...firstReceiptUnits.map((unit) => unit.id));
    expect(firstReceiptUnits[0]?.pieceCode).toMatch(/-P001$/);

    const moreUnits = await addInventoryUnits({ productId, quantity: 1 });
    unitIds.push(moreUnits.units[0]!.id);
    expect(moreUnits.units[0]!.pieceCode).toMatch(/-P002$/);
    const pieceCodes = await Promise.all(Array.from({ length: 5 }, () =>
      prisma.$transaction((tx) => generatePieceCode(tx, productId, storedProduct.productCode)),
    ));
    expect(new Set(pieceCodes).size).toBe(5);
    expect(pieceCodes.map((code) => Number(code.slice(-3))).sort((a, b) => a - b))
      .toEqual([3, 4, 5, 6, 7]);

    const parallelOrder = await makeOrderedPurchaseOrder(2);
    const parallelReceipts = await Promise.all([
      postReceipt(parallelOrder.id, parallelOrder.itemId, `prisma7-parallel-a-${suffix}`),
      postReceipt(parallelOrder.id, parallelOrder.itemId, `prisma7-parallel-b-${suffix}`),
    ]);
    expect(parallelReceipts.map((response) => response.status).sort()).toEqual([201, 201]);
    purchaseReceiptIds.push(...parallelReceipts.map((response) => response.body.data.id as string));
    const receivedQuantity = await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: parallelOrder.itemId } });
    expect(receivedQuantity.receivedQuantity).toBe(2);

    const rollbackId = randomUUID();
    await expect(prisma.$transaction(async (tx) => {
      await tx.product.create({
        data: {
          id: rollbackId,
          productCode: `ROLLBACK-${suffix}`,
          name: `Rollback ${suffix}`,
          categoryId,
          varietyId,
          defaultSellingPrice: new Prisma.Decimal("1.00"),
          gstRate: new Prisma.Decimal("0"),
        },
      });
      throw new Error("intentional regression-test rollback");
    })).rejects.toThrow("intentional regression-test rollback");
    expect(await prisma.product.findUnique({ where: { id: rollbackId } })).toBeNull();
  });

  it("preserves status lifecycle movements, inspection checks, actor history and pagination", async () => {
    const result = await addInventoryUnits({ productId, quantity: 1 });
    const unit = result.units[0]!;
    unitIds.push(unit.id);

    const transition = async (status: string, inspectionOutcome?: string, reason = `Prisma 7 regression ${status}`) => {
      const response = await request(app)
        .patch(`/api/inventory/units/${unit.id}/status`)
        .set("Authorization", `Bearer ${staffToken}`)
        .send({ status, reason, ...(inspectionOutcome ? { inspectionOutcome } : {}) });
      return response;
    };

    expect((await transition("RESERVED", undefined, "   ")).status).toBe(400);
    expect((await transition("RESERVED", undefined, "r".repeat(501))).status).toBe(400);
    expect((await transition("RESERVED", "PASS")).status).toBe(400);
    expect((await transition("RESERVED")).status).toBe(200);
    expect((await transition("SOLD")).status).toBe(200);
    expect((await transition("RETURNED")).status).toBe(200);
    expect((await transition("AVAILABLE")).status).toBe(400);
    expect((await transition("AVAILABLE", "FAIL")).status).toBe(400);
    expect((await transition("DAMAGED", "PASS")).status).toBe(400);
    expect((await transition("AVAILABLE", "PASS")).status).toBe(200);
    expect((await transition("DAMAGED")).status).toBe(200);
    expect((await transition("AVAILABLE")).status).toBe(409);

    const movements = await prisma.stockMovement.findMany({
      where: { inventoryUnitId: unit.id },
      orderBy: { createdAt: "asc" },
      select: { movementType: true, quantity: true },
    });
    expect(movements.map((movement) => movement.movementType)).toEqual([
      "OPENING", "SALE", "SALE_RETURN", "DAMAGE",
    ]);
    expect(movements.every((movement) => movement.quantity === 1)).toBe(true);

    const history = await request(app)
      .get(`/api/inventory/units/${unit.id}/status-history?page=1&limit=2`)
      .set("Authorization", `Bearer ${staffToken}`);
    expect(history.status).toBe(200);
    expect(history.body.pagination).toMatchObject({ totalRecords: 5, currentPage: 1, pageSize: 2, totalPages: 3 });
    expect(history.body.data[0].performedBy).toMatchObject({ id: staffId });
    expect(history.body.data[0].performedBy).not.toHaveProperty("passwordHash");

    let constraintError = "";
    try {
      await prisma.$transaction(async (tx) => tx.$executeRaw`
          INSERT INTO "inventory_unit_status_history"
            ("id", "inventoryUnitId", "fromStatus", "toStatus", "performedByUserId", "reason", "inspectionOutcome")
          VALUES (${randomUUID()}::uuid, ${unit.id}::uuid, 'RETURNED'::"PieceStatus", 'AVAILABLE'::"PieceStatus", ${staffId}::uuid, 'invalid inspection regression', NULL)
        `);
    } catch (error) {
      constraintError = error instanceof Error ? error.message : String(error);
    }
    expect(constraintError).toContain("inventory_unit_status_history_inspection_check_corrected");

    const failedInspectionUnit = (await addInventoryUnits({ productId, quantity: 1 })).units[0]!;
    unitIds.push(failedInspectionUnit.id);
    for (const [status, inspectionOutcome] of [["SOLD", undefined], ["RETURNED", undefined], ["DAMAGED", "FAIL"]] as const) {
      const response = await request(app)
        .patch(`/api/inventory/units/${failedInspectionUnit.id}/status`)
        .set("Authorization", `Bearer ${staffToken}`)
        .send({ status, reason: `Prisma 7 failed-inspection ${status}`, ...(inspectionOutcome ? { inspectionOutcome } : {}) });
      expect(response.status).toBe(200);
    }
    const failedInspectionMovements = await prisma.stockMovement.findMany({
      where: { inventoryUnitId: failedInspectionUnit.id },
      orderBy: { createdAt: "asc" },
      select: { movementType: true },
    });
    expect(failedInspectionMovements.map((movement) => movement.movementType))
      .toEqual(["OPENING", "SALE", "SALE_RETURN", "DAMAGE"]);
  });

  it("allows one concurrent conditional status transition and rejects its competitor", async () => {
    const result = await addInventoryUnits({ productId, quantity: 1 });
    const unit = result.units[0]!;
    unitIds.push(unit.id);
    const responses = await Promise.all(["RESERVED", "RESERVED"].map((status) =>
      request(app)
        .patch(`/api/inventory/units/${unit.id}/status`)
        .set("Authorization", `Bearer ${staffToken}`)
        .send({ status, reason: "Concurrent status update regression" }),
    ));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await prisma.inventoryUnitStatusHistory.count({ where: { inventoryUnitId: unit.id } })).toBe(1);
  });
});
