import { describe, expect, it } from "vitest";
import { addBulkInventorySchema } from "../../src/validators/bulk-inventory.validator.js";
import {
  addInventoryUnitsSchema,
  changeInventoryUnitStatusSchema,
  inventoryUnitStatusHistoryQuerySchema,
} from "../../src/validators/inventory.validator.js";
import { deductBulkStockSchema } from "../../src/validators/stock-deduction.validator.js";

const productId = "f8e05b27-ad91-4f35-93e1-a84a93e51f6e";
const statusChange = { status: "RESERVED", reason: "Held for customer pickup" };

describe("changeInventoryUnitStatusSchema", () => {
  it.each(["AVAILABLE", "RESERVED", "SOLD", "RETURNED", "DAMAGED"])(
    "accepts %s with a reason and no inspection outcome",
    (status) => {
      const input = { ...statusChange, status };
      expect(changeInventoryUnitStatusSchema.parse(input)).toStrictEqual(input);
    },
  );

  it.each([
    { input: " \tHeld for customer pickup\n", expected: "Held for customer pickup" },
    { input: "x", expected: "x" },
    { input: "r".repeat(500), expected: "r".repeat(500) },
    { input: ` ${"r".repeat(500)} `, expected: "r".repeat(500) },
  ])("normalizes valid reason %#", ({ input, expected }) => {
    expect(changeInventoryUnitStatusSchema.parse({ ...statusChange, reason: input }))
      .toStrictEqual({ ...statusChange, reason: expected });
  });

  it.each([
    ["missing", { status: "RESERVED" }, "reason"],
    ["empty", { ...statusChange, reason: "" }, "reason"],
    ["whitespace-only", { ...statusChange, reason: " \t\n" }, "reason"],
    ["501-character", { ...statusChange, reason: "r".repeat(501) }, "reason"],
    ["numeric", { ...statusChange, reason: 1 }, "reason"],
    ["null", { ...statusChange, reason: null }, "reason"],
    ["missing", { reason: statusChange.reason }, "status"],
    ["unsupported", { ...statusChange, status: "LOST" }, "status"],
    ["numeric", { ...statusChange, status: 1 }, "status"],
    ["unsupported", { ...statusChange, inspectionOutcome: "PENDING" }, "inspectionOutcome"],
    ["boolean", { ...statusChange, inspectionOutcome: true }, "inspectionOutcome"],
    ["null", { ...statusChange, inspectionOutcome: null }, "inspectionOutcome"],
  ] as const)("rejects a %s %j in %s", (_description, input, field) => {
    expect(changeInventoryUnitStatusSchema.safeParse(input)).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ path: [field] })] },
    });
  });

  it.each([
    { status: "AVAILABLE", inspectionOutcome: "PASS" },
    { status: "DAMAGED", inspectionOutcome: "FAIL" },
  ])("accepts inspection outcome $inspectionOutcome", (inspection) => {
    const input = { ...statusChange, ...inspection };
    expect(changeInventoryUnitStatusSchema.parse(input)).toStrictEqual(input);
  });

  it.each(["fromStatus", "performedByUserId", "extra"])("rejects the unexpected field %s", (field) => {
    expect(changeInventoryUnitStatusSchema.safeParse({ ...statusChange, [field]: "unexpected" }))
      .toMatchObject({
        success: false,
        error: { issues: [expect.objectContaining({ code: "unrecognized_keys", keys: [field] })] },
      });
  });
});

describe("inventoryUnitStatusHistoryQuerySchema", () => {
  it.each([
    { query: {}, expected: { page: 1, limit: 10 } },
    { query: { page: "3", limit: "25" }, expected: { page: 3, limit: 25 } },
    { query: { page: "2" }, expected: { page: 2, limit: 10 } },
    { query: { limit: "100" }, expected: { page: 1, limit: 100 } },
    { query: { page: "1", limit: "1" }, expected: { page: 1, limit: 1 } },
  ])("parses $query as $expected", ({ query, expected }) => {
    expect(inventoryUnitStatusHistoryQuerySchema.parse(query)).toStrictEqual(expected);
  });

  it.each([
    ["page", "0"],
    ["page", "-1"],
    ["page", "1.5"],
    ["page", "abc"],
    ["limit", "0"],
    ["limit", "-1"],
    ["limit", "1.5"],
    ["limit", "abc"],
    ["limit", "101"],
  ])("rejects %s=%s", (field, value) => {
    expect(inventoryUnitStatusHistoryQuerySchema.safeParse({ [field]: value })).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ path: [field] })] },
    });
  });

  it("rejects unexpected query parameters", () => {
    expect(inventoryUnitStatusHistoryQuerySchema.safeParse({ page: "2", offset: "1" }))
      .toMatchObject({
        success: false,
        error: { issues: [expect.objectContaining({ code: "unrecognized_keys", keys: ["offset"] })] },
      });
  });
});

const stockValidators = [
  { name: "addInventoryUnitsSchema", schema: addInventoryUnitsSchema, max: 1_000, identifiers: { productId } },
  { name: "addBulkInventorySchema", schema: addBulkInventorySchema, max: 10_000, identifiers: { productId, batchCode: "B01" } },
  { name: "deductBulkStockSchema", schema: deductBulkStockSchema, max: 10_000, identifiers: { productId, batchCode: "B01" } },
];

describe.each(stockValidators)("$name", ({ schema, max, identifiers }) => {
  it.each([1, 5, max])("accepts a valid UUID and quantity %s", (quantity) => {
    const input = { ...identifiers, quantity };
    expect(schema.parse(input)).toStrictEqual(input);
  });

  it.each([
    { field: "productId", value: "not-a-uuid" },
    { field: "productId", value: "f8e05b27-ad91-4f35-03e1-a84a93e51f6e" },
    { field: "productId", value: 123 },
    { field: "quantity", value: 0 },
    { field: "quantity", value: -1 },
    { field: "quantity", value: max + 1 },
    { field: "quantity", value: 1.5 },
    { field: "quantity", value: "1" },
  ])("rejects $field=$value", ({ field, value }) => {
    expect(schema.safeParse({ ...identifiers, quantity: 1, [field]: value })).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ path: [field] })] },
    });
  });

  it.each(["productId", "quantity"])("requires %s", (field) => {
    const input: Record<string, unknown> = { ...identifiers, quantity: 1 };
    delete input[field];
    expect(schema.safeParse(input)).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ path: [field] })] },
    });
  });
});

describe.each([
  { name: "bulk addition", schema: addBulkInventorySchema },
  { name: "bulk deduction", schema: deductBulkStockSchema },
])("$name batch code", ({ schema }) => {
  it.each(["B1", "B".repeat(80)])("accepts and trims a valid batch code (%#)", (batchCode) => {
    expect(schema.parse({ productId, quantity: 1, batchCode: ` ${batchCode} \t` }))
      .toStrictEqual({ productId, quantity: 1, batchCode });
  });

  it.each([
    { description: "a missing code", fields: {} },
    { description: "a blank code", fields: { batchCode: "  " } },
    { description: "a one-character code", fields: { batchCode: "B" } },
    { description: "an 81-character code", fields: { batchCode: "B".repeat(81) } },
    { description: "a numeric code", fields: { batchCode: 123 } },
  ])("rejects $description", ({ fields }) => {
    expect(schema.safeParse({ productId, quantity: 1, ...fields })).toMatchObject({
      success: false,
      error: { issues: [expect.objectContaining({ path: ["batchCode"] })] },
    });
  });
});
