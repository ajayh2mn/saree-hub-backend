import { Prisma } from "../generated/prisma/client.js";
import type { InspectionOutcome, PieceStatus } from "../generated/prisma/client.js";

import prisma from "../lib/prisma.js";
import { lockInventoryProducts } from "../lib/lock-inventory-products.js";
import { generatePieceCode } from "./code-generator.service.js";

const MAX_STATUS_CHANGE_REASON_LENGTH = 500;

const allowedStatusTransitions: Record<PieceStatus, readonly PieceStatus[]> = {
  AVAILABLE: ["RESERVED", "SOLD", "DAMAGED"],
  RESERVED: ["AVAILABLE", "SOLD"],
  SOLD: ["RETURNED"],
  RETURNED: ["AVAILABLE", "DAMAGED"],
  DAMAGED: [],
};

export class InventoryUnitStatusError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "InventoryUnitStatusError";
  }
}

export class InventoryProductNotFoundError extends Error {
  constructor() {
    super("Product not found");
    this.name = "InventoryProductNotFoundError";
  }
}

interface ChangeInventoryUnitStatusInput {
  inventoryUnitId: string;
  toStatus: PieceStatus;
  performedByUserId: string;
  reason: string;
  inspectionOutcome?: InspectionOutcome | undefined;
}

export async function changeInventoryUnitStatus(
  input: ChangeInventoryUnitStatusInput,
) {
  const reason = input.reason.trim();
  if (!reason || reason.length > MAX_STATUS_CHANGE_REASON_LENGTH) {
    throw new InventoryUnitStatusError(
      `Reason must contain between 1 and ${MAX_STATUS_CHANGE_REASON_LENGTH} characters`,
      400,
    );
  }

  if (
    input.inspectionOutcome !== undefined &&
    input.inspectionOutcome !== "PASS" &&
    input.inspectionOutcome !== "FAIL"
  ) {
    throw new InventoryUnitStatusError("Invalid inspection outcome", 400);
  }

  return prisma.$transaction(async (tx) => {
    const unit = await tx.inventoryUnit.findUnique({
      where: { id: input.inventoryUnitId },
      select: {
        id: true,
        productId: true,
        status: true,
        pieceCode: true,
        barcode: true,
        createdAt: true,
        product: { select: { inventoryTracking: true } },
      },
    });

    if (!unit) {
      throw new InventoryUnitStatusError("Inventory unit not found", 404);
    }

    if (unit.product.inventoryTracking !== "UNIQUE_PIECE") {
      throw new InventoryUnitStatusError(
        "Status changes are only supported for unique-piece inventory",
        400,
      );
    }

    const fromStatus = unit.status;
    if (!allowedStatusTransitions[fromStatus].includes(input.toStatus)) {
      throw new InventoryUnitStatusError(
        `Transition from ${fromStatus} to ${input.toStatus} is not allowed`,
        409,
      );
    }

    if (fromStatus === "RETURNED") {
      const requiredOutcome = input.toStatus === "AVAILABLE" ? "PASS" : "FAIL";
      if (input.inspectionOutcome !== requiredOutcome) {
        throw new InventoryUnitStatusError(
          `Transition from RETURNED to ${input.toStatus} requires inspection outcome ${requiredOutcome}`,
          400,
        );
      }
    } else if (input.inspectionOutcome !== undefined) {
      throw new InventoryUnitStatusError(
        "Inspection outcome is only valid for transitions from RETURNED",
        400,
      );
    }

    const updated = await tx.inventoryUnit.updateMany({
      where: {
        id: unit.id,
        status: fromStatus,
      },
      data: { status: input.toStatus },
    });

    if (updated.count !== 1) {
      throw new InventoryUnitStatusError(
        "Inventory unit status changed concurrently; refresh and try again",
        409,
      );
    }

    const history = await tx.inventoryUnitStatusHistory.create({
      data: {
        inventoryUnitId: unit.id,
        fromStatus,
        toStatus: input.toStatus,
        performedByUserId: input.performedByUserId,
        reason,
        inspectionOutcome: input.inspectionOutcome ?? null,
      },
    });

    let movementType: "SALE" | "SALE_RETURN" | "DAMAGE" | undefined;
    if (input.toStatus === "SOLD") {
      movementType = "SALE";
    } else if (fromStatus === "SOLD" && input.toStatus === "RETURNED") {
      movementType = "SALE_RETURN";
    } else if (input.toStatus === "DAMAGED") {
      movementType = "DAMAGE";
    }

    if (movementType) {
      await tx.stockMovement.create({
        data: {
          productId: unit.productId,
          inventoryUnitId: unit.id,
          movementType,
          quantity: 1,
          reference: unit.pieceCode,
          notes: reason,
        },
      });
    }

    return {
      inventoryUnit: {
        id: unit.id,
        productId: unit.productId,
        pieceCode: unit.pieceCode,
        barcode: unit.barcode,
        status: input.toStatus,
        createdAt: unit.createdAt,
      },
      statusChange: {
        id: history.id,
        fromStatus: history.fromStatus,
        toStatus: history.toStatus,
        performedByUserId: history.performedByUserId,
        reason: history.reason,
        inspectionOutcome: history.inspectionOutcome,
        createdAt: history.createdAt,
      },
    };
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  });
}

export async function getInventoryUnitStatusHistory(
  inventoryUnitId: string,
  page: number,
  limit: number,
) {
  return prisma.$transaction(async (tx) => {
    const unit = await tx.inventoryUnit.findUnique({
      where: { id: inventoryUnitId },
      select: { id: true },
    });

    if (!unit) {
      throw new InventoryUnitStatusError("Inventory unit not found", 404);
    }

    const where = { inventoryUnitId: unit.id };
    const [totalRecords, records] = await Promise.all([
      tx.inventoryUnitStatusHistory.count({ where }),
      tx.inventoryUnitStatusHistory.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          fromStatus: true,
          toStatus: true,
          reason: true,
          inspectionOutcome: true,
          createdAt: true,
          performedBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      }),
    ]);

    return {
      records,
      totalRecords,
      currentPage: page,
      pageSize: limit,
      totalPages: Math.ceil(totalRecords / limit),
    };
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

// ==========================================
// 1. UNIQUE PIECE INVENTORY
// ==========================================

interface AddInventoryInput {
  productId: string;
  quantity: number;
}

export async function addInventoryUnits(input: AddInventoryInput) {
  return prisma.$transaction(async (tx) => {
    await lockInventoryProducts(tx, [input.productId]);
    const product = await tx.product.findUnique({
      where: { id: input.productId },
    });

    if (!product) {
      throw new InventoryProductNotFoundError();
    }

    if (!product.isActive) {
      throw new Error("Product not found or inactive");
    }

    if (product.inventoryTracking !== "UNIQUE_PIECE") {
      throw new Error("This product uses bulk inventory tracking");
    }

    const createdUnits = [];

    for (let i = 0; i < input.quantity; i++) {
      const pieceCode = await generatePieceCode(
        tx,
        product.id,
        product.productCode,
      );

      const unit = await tx.inventoryUnit.create({
        data: {
          productId: product.id,
          pieceCode,
          status: "AVAILABLE",
        },
      });

      await tx.stockMovement.create({
        data: {
          productId: product.id,
          inventoryUnitId: unit.id,
          movementType: "OPENING",
          quantity: 1,
          reference: "INITIAL_STOCK",
          notes: "Initial inventory added",
        },
      });

      createdUnits.push(unit);
    }

    return {
      productCode: product.productCode,
      quantityAdded: createdUnits.length,
      units: createdUnits,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

// ==========================================
// 2. GET UNIQUE PIECE INVENTORY
// ==========================================

export async function getProductInventory(productId: string) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: {
      inventoryUnits: {
        orderBy: { pieceCode: "asc" },
        select: {
          id: true,
          pieceCode: true,
          barcode: true,
          status: true,
          createdAt: true,
        },
      },
    },
  });

  if (!product) {
    throw new InventoryProductNotFoundError();
  }

  return product.inventoryUnits;
}

// ==========================================
// 3. BULK INVENTORY
// ==========================================

interface AddBulkInventoryInput {
  productId: string;
  batchCode: string;
  quantity: number;
}

export async function addBulkInventory(input: AddBulkInventoryInput) {
  return prisma.$transaction(async (tx) => {
    await lockInventoryProducts(tx, [input.productId]);
    // Verify product
    const product = await tx.product.findUnique({
      where: {
        id: input.productId,
      },
    });

    if (!product) {
      throw new InventoryProductNotFoundError();
    }

    if (!product.isActive) {
      throw new Error("Product not found or inactive");
    }

    // Verify inventory tracking type
    if (product.inventoryTracking !== "BULK") {
      throw new Error("This product uses individual piece tracking");
    }

    // Add or update batch quantity
    const batch = await tx.stockBatch.upsert({
      where: {
        productId_batchCode: {
          productId: input.productId,
          batchCode: input.batchCode,
        },
      },
      create: {
        productId: input.productId,
        batchCode: input.batchCode,
        quantity: input.quantity,
      },
      update: {
        quantity: {
          increment: input.quantity,
        },
      },
    });

    // Record stock movement
    await tx.stockMovement.create({
      data: {
        productId: input.productId,
        movementType: "PURCHASE",
        quantity: input.quantity,
        reference: input.batchCode,
        notes: "Bulk inventory added",
      },
    });

    return {
      productCode: product.productCode,
      batchCode: batch.batchCode,
      totalBatchQuantity: batch.quantity,
      quantityAdded: input.quantity,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

export async function getBulkInventory(productId: string) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
  });

  if (!product) {
    throw new InventoryProductNotFoundError();
  }

  if (!product.isActive) {
    throw new Error("Product not found or inactive");
  }

  if (product.inventoryTracking !== "BULK") {
    throw new Error("This product does not use bulk inventory");
  }

  const batches = await prisma.stockBatch.findMany({
    where: { productId },
    orderBy: { createdAt: "asc" },
  });

  const totalStock = batches.reduce(
    (total, batch) => total + batch.quantity,
    0,
  );

  return {
    productCode: product.productCode,
    totalStock,
    batches,
  };
}

interface DeductBulkStockInput {
  productId: string;
  batchCode: string;
  quantity: number;
}

export async function deductBulkStock(input: DeductBulkStockInput) {
  return prisma.$transaction(async (tx) => {
    const product = await tx.product.findUnique({
      where: { id: input.productId },
    });

    if (!product) {
      throw new InventoryProductNotFoundError();
    }

    if (!product.isActive) {
      throw new Error("Product not found or inactive");
    }

    if (product.inventoryTracking !== "BULK") {
      throw new Error("This product does not use bulk inventory");
    }

    // Atomically deduct only when sufficient stock exists.
    const result = await tx.stockBatch.updateMany({
      where: {
        productId: input.productId,
        batchCode: input.batchCode,
        quantity: {
          gte: input.quantity,
        },
      },
      data: {
        quantity: {
          decrement: input.quantity,
        },
      },
    });

    if (result.count === 0) {
      throw new Error("Batch not found or insufficient stock");
    }

    const batch = await tx.stockBatch.findUniqueOrThrow({
      where: {
        productId_batchCode: {
          productId: input.productId,
          batchCode: input.batchCode,
        },
      },
    });

    await tx.stockMovement.create({
      data: {
        productId: input.productId,
        movementType: "SALE",
        quantity: input.quantity,
        reference: input.batchCode,
        notes: "Bulk stock deducted for sale",
      },
    });

    return {
      productCode: product.productCode,
      batchCode: batch.batchCode,
      quantityDeducted: input.quantity,
      remainingStock: batch.quantity,
    };
  });
}
