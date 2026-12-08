-- Install the NULL-safe inspection constraint before removing the previous one.
ALTER TABLE "inventory_unit_status_history"
ADD CONSTRAINT "inventory_unit_status_history_inspection_check_corrected"
CHECK (
    CASE
        WHEN "fromStatus" = 'RETURNED' AND "toStatus" = 'AVAILABLE'
            THEN "inspectionOutcome" IS NOT DISTINCT FROM 'PASS'::"InspectionOutcome"
        WHEN "fromStatus" = 'RETURNED' AND "toStatus" = 'DAMAGED'
            THEN "inspectionOutcome" IS NOT DISTINCT FROM 'FAIL'::"InspectionOutcome"
        ELSE "inspectionOutcome" IS NULL
    END
);

ALTER TABLE "inventory_unit_status_history"
DROP CONSTRAINT "inventory_unit_status_history_inspection_check";
