BEGIN;

DELETE FROM "brands" AS brand
WHERE brand."id" = '00000000-0000-4000-8000-000000000001'::uuid
  AND brand."name" = 'Unassigned'
  AND NOT EXISTS (
    SELECT 1
    FROM "products" AS product
    WHERE product."brand_id" = brand."id"
  );

COMMIT;
