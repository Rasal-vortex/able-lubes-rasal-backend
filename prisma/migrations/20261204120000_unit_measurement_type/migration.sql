CREATE TYPE "UnitMeasurementType" AS ENUM ('QUANTITY', 'WEIGHT', 'LIQUID');

ALTER TABLE "units"
ADD COLUMN "measurement_type" "UnitMeasurementType" NOT NULL DEFAULT 'QUANTITY';

-- Preserve the existing kilogram-to-gram billing behavior by classifying every
-- unit that the old frontend or backend already treated as kilograms.
UPDATE "units"
SET "measurement_type" = 'WEIGHT'
WHERE lower(trim("name")) IN ('kilogram', 'kilograms')
   OR lower(trim(coalesce("symbol", ''))) = 'kg';

-- Classify only the canonical litre names/symbols. Decimal rules remain in the
-- existing allows_decimals column; this does not add millilitre conversion.
UPDATE "units"
SET "measurement_type" = 'LIQUID'
WHERE "measurement_type" = 'QUANTITY'
  AND (lower(trim("name")) IN ('litre', 'liter')
       OR lower(trim(coalesce("symbol", ''))) = 'l');
