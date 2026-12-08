import { Prisma } from "../generated/prisma/client.js";

// Acquire these locks before inspecting tracking or creating stock. Multiple
// products are locked in UUID order so overlapping receipts use the same order.
export async function lockInventoryProducts(tx: Prisma.TransactionClient, productIds: readonly string[]) {
  if (productIds.length === 0) return;

  await tx.$queryRaw`
    SELECT id
    FROM "products"
    WHERE id IN (${Prisma.join(productIds.map((id) => Prisma.sql`${id}::uuid`))})
    ORDER BY id
    FOR UPDATE
  `;
}
