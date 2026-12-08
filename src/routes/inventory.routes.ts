
import { Router } from "express";
import type { ErrorRequestHandler } from "express";

import {
  addInventoryUnitsSchema,
  changeInventoryUnitStatusSchema,
  inventoryProductIdSchema,
  inventoryUnitStatusHistoryQuerySchema,
} from "../validators/inventory.validator.js";
import { z } from "zod";

import {
  addBulkInventorySchema,
} from "../validators/bulk-inventory.validator.js";

import {
  deductBulkStockSchema,
} from "../validators/stock-deduction.validator.js";

import {
  addInventoryUnits,
  getProductInventory,
  addBulkInventory,
  getBulkInventory,
  deductBulkStock,
  changeInventoryUnitStatus,
  getInventoryUnitStatusHistory,
  InventoryProductNotFoundError,
  InventoryUnitStatusError,
} from "../services/inventory.service.js";

const router = Router();

// ==========================================
// 1. ADD UNIQUE PIECE INVENTORY
// ==========================================

router.post("/units", async (req, res, next) => {
  try {
    const validation = addInventoryUnitsSchema.safeParse(req.body);

    if (!validation.success) {
      res.status(400).json({
        success: false,
        message: "Invalid inventory data",
        errors: validation.error.flatten(),
      });
      return;
    }

    const result = await addInventoryUnits(validation.data);

    res.status(201).json({
      success: true,
      message: "Inventory units added successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
});

router.patch("/units/:unitId/status", async (req, res, next) => {
  const unitIdValidation = z.string().uuid().safeParse(req.params.unitId);
  if (!unitIdValidation.success) {
    res.status(400).json({ success: false, message: "Invalid inventory unit ID" });
    return;
  }

  const bodyValidation = changeInventoryUnitStatusSchema.safeParse(req.body);
  if (!bodyValidation.success) {
    res.status(400).json({
      success: false,
      message: "Invalid inventory status change",
      errors: bodyValidation.error.flatten().fieldErrors,
    });
    return;
  }

  const user = req.authenticatedUser;
  if (!user) {
    res.status(401).json({ success: false, message: "Authentication required" });
    return;
  }

  try {
    const result = await changeInventoryUnitStatus({
      inventoryUnitId: unitIdValidation.data,
      toStatus: bodyValidation.data.status,
      reason: bodyValidation.data.reason,
      ...(bodyValidation.data.inspectionOutcome !== undefined
        ? { inspectionOutcome: bodyValidation.data.inspectionOutcome }
        : {}),
      performedByUserId: user.id,
    });

    res.status(200).json({
      success: true,
      message: "Inventory unit status updated successfully",
      data: result,
    });
  } catch (error) {
    if (error instanceof InventoryUnitStatusError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    next(error);
  }
});

router.get("/units/:unitId/status-history", async (req, res, next) => {
  const unitIdValidation = z.string().uuid().safeParse(req.params.unitId);
  if (!unitIdValidation.success) {
    res.status(400).json({ success: false, message: "Invalid inventory unit ID" });
    return;
  }

  const paginationValidation = inventoryUnitStatusHistoryQuerySchema.safeParse(req.query);
  if (!paginationValidation.success) {
    res.status(400).json({
      success: false,
      message: "Invalid pagination parameters",
      errors: paginationValidation.error.flatten().fieldErrors,
    });
    return;
  }

  try {
    const result = await getInventoryUnitStatusHistory(
      unitIdValidation.data,
      paginationValidation.data.page,
      paginationValidation.data.limit,
    );

    const { records, totalRecords, currentPage, pageSize, totalPages } = result;
    res.status(200).json({
      success: true,
      message: "Inventory unit status history fetched successfully",
      data: records,
      pagination: { totalRecords, currentPage, pageSize, totalPages },
    });
  } catch (error) {
    if (error instanceof InventoryUnitStatusError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    next(error);
  }
});

// ==========================================
// 2. GET UNIQUE PIECE INVENTORY
// ==========================================

router.get("/products/:productId/units", async (req, res, next) => {
  const productId = inventoryProductIdSchema.safeParse(req.params.productId);
  if (!productId.success) {
    res.status(400).json({ success: false, message: "Invalid product ID" });
    return;
  }

  try {
    const result = await getProductInventory(productId.data);

    res.status(200).json({
      success: true,
      message: "Inventory fetched successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 3. ADD BULK INVENTORY
// ==========================================

router.post("/bulk", async (req, res, next) => {
  try {
    const validation = addBulkInventorySchema.safeParse(req.body);

    if (!validation.success) {
      res.status(400).json({
        success: false,
        message: "Invalid bulk inventory data",
        errors: validation.error.flatten(),
      });
      return;
    }

    const result = await addBulkInventory(validation.data);

    res.status(201).json({
      success: true,
      message: "Bulk inventory added successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 4. GET BULK INVENTORY
// ==========================================

router.get("/bulk/:productId", async (req, res, next) => {
  const productId = inventoryProductIdSchema.safeParse(req.params.productId);
  if (!productId.success) {
    res.status(400).json({ success: false, message: "Invalid product ID" });
    return;
  }

  try {
    const result = await getBulkInventory(productId.data);

    res.status(200).json({
      success: true,
      message: "Bulk inventory fetched successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 5. DEDUCT BULK STOCK
// ==========================================

router.post("/bulk/deduct", async (req, res, next) => {
  try {
    const validation = deductBulkStockSchema.safeParse(req.body);

    if (!validation.success) {
      res.status(400).json({
        success: false,
        message: "Invalid stock deduction data",
        errors: validation.error.flatten(),
      });
      return;
    }

    const result = await deductBulkStock(validation.data);

    res.status(200).json({
      success: true,
      message: "Stock deducted successfully",
      data: result,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Batch not found or insufficient stock"
    ) {
      res.status(409).json({
        success: false,
        message: error.message,
      });
      return;
    }

    next(error);
  }
});

const handleInventoryProductError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (error instanceof InventoryProductNotFoundError) {
    res.status(404).json({ success: false, message: error.message });
    return;
  }
  next(error);
};

router.use(handleInventoryProductError);

export default router;
