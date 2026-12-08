
import { z } from "zod";

export const inventoryProductIdSchema = z.string().uuid();

export const addInventoryUnitsSchema = z.object({
  productId: inventoryProductIdSchema,

  quantity: z
    .number()
    .int()
    .min(1)
    .max(1000),
});

export const changeInventoryUnitStatusSchema = z.object({
  status: z.enum(["AVAILABLE", "RESERVED", "SOLD", "RETURNED", "DAMAGED"]),
  reason: z.string().trim().min(1).max(500),
  inspectionOutcome: z.enum(["PASS", "FAIL"]).optional(),
}).strict();

export const inventoryUnitStatusHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
}).strict();
