-- CreateEnum
CREATE TYPE "InspectionOutcome" AS ENUM ('PASS', 'FAIL');

-- CreateTable
CREATE TABLE "inventory_unit_status_history" (
    "id" UUID NOT NULL,
    "inventoryUnitId" UUID NOT NULL,
    "fromStatus" "PieceStatus" NOT NULL,
    "toStatus" "PieceStatus" NOT NULL,
    "performedByUserId" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "inspectionOutcome" "InspectionOutcome",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_unit_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "inventory_unit_status_history_inventoryUnitId_createdAt_idx" ON "inventory_unit_status_history"("inventoryUnitId", "createdAt");

-- CreateIndex
CREATE INDEX "inventory_unit_status_history_performedByUserId_createdAt_idx" ON "inventory_unit_status_history"("performedByUserId", "createdAt");

-- AddForeignKey
ALTER TABLE "inventory_unit_status_history" ADD CONSTRAINT "inventory_unit_status_history_inventoryUnitId_fkey" FOREIGN KEY ("inventoryUnitId") REFERENCES "inventory_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_unit_status_history" ADD CONSTRAINT "inventory_unit_status_history_performedByUserId_fkey" FOREIGN KEY ("performedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddCheckConstraint
ALTER TABLE "inventory_unit_status_history"
ADD CONSTRAINT "inventory_unit_status_history_inspection_check"
CHECK (
    (
        "fromStatus" = 'RETURNED'
        AND "toStatus" = 'AVAILABLE'
        AND "inspectionOutcome" = 'PASS'
    )
    OR (
        "fromStatus" = 'RETURNED'
        AND "toStatus" = 'DAMAGED'
        AND "inspectionOutcome" = 'FAIL'
    )
    OR (
        NOT (
            "fromStatus" = 'RETURNED'
            AND "toStatus" IN ('AVAILABLE', 'DAMAGED')
        )
        AND "inspectionOutcome" IS NULL
    )
);
