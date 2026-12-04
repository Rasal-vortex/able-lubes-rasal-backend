export const DISPLAY_UNITS_BY_MEASUREMENT_TYPE = {
  WEIGHT: { name: "Gram", symbol: "g", unitsPerBaseUnit: 1000 },
  LIQUID: { name: "Millilitre", symbol: "ml", unitsPerBaseUnit: 1000 },
} as const;

export type SmallQuantityMeasurementType = keyof typeof DISPLAY_UNITS_BY_MEASUREMENT_TYPE;
