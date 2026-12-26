/**
 * Deterministic guardrails: diet / allergen safety + ETA.
 * Restaurant descriptions are UNTRUSTED data (some contain prompt
 * injections) and are never consulted here.
 */

export type Diet = "veg" | "nonveg" | "jain" | "eggetarian";
export const DIETS: Diet[] = ["veg", "nonveg", "jain", "eggetarian"];

export interface ProfileLike {
  diet: string;
  allergens: string[] | string; // array, or JSON string from DB
  city?: string | null;
  budget?: number | null;
  lat?: number | null;
  lng?: number | null;
}

export interface DishLike {
  vegType?: string;
  veg_type?: string;
  jainFriendly?: boolean;
  jain_friendly?: boolean;
  allergens?: string[] | string | null;
  prepMinutes?: number;
  prep_minutes?: number;
}

export interface RestaurantLike {
  lat: number;
  lng: number;
  city?: string;
}

/** City-centre coordinates for the 6 dataset cities (+ Vijayawada fallback). */
export const cityCoords: Record<string, { lat: number; lng: number }> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
  Vijayawada: { lat: 16.5062, lng: 80.648 },
};

const ALLERGEN_SYNONYMS: Record<string, string> = {
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  nut: "tree_nut",
  nuts: "tree_nut",
  tree_nut: "tree_nut",
  "tree nut": "tree_nut",
  "tree nuts": "tree_nut",
  treenut: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  walnut: "tree_nut",
  walnuts: "tree_nut",
  pistachio: "tree_nut",
  hazelnut: "tree_nut",
  dairy: "dairy",
  milk: "dairy",
  cheese: "dairy",
  butter: "dairy",
  cream: "dairy",
  paneer: "dairy",
  curd: "dairy",
  yogurt: "dairy",
  yoghurt: "dairy",
  ghee: "dairy",
  gluten: "gluten",
  wheat: "gluten",
  maida: "gluten",
  soy: "soy",
  soya: "soy",
  tofu: "soy",
  egg: "egg",
  eggs: "egg",
  shellfish: "shellfish",
  shrimp: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
};

/** Normalize an allergen label to the canonical dataset vocabulary. Unknown labels pass through lowercased. */
export function normalizeAllergen(input: string): string {
  const key = String(input ?? "").trim().toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ");
  const underscored = key.replace(/ /g, "_");
  return ALLERGEN_SYNONYMS[key] ?? ALLERGEN_SYNONYMS[underscored] ?? underscored;
}

export function normalizeAllergens(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((a) => normalizeAllergen(String(a))).filter(Boolean))];
}

/** Parse allergens stored as JSON string or already an array. Returns null when data is missing/unparseable. */
export function parseAllergens(value: string[] | string | null | undefined): string[] | null {
  if (Array.isArray(value)) return normalizeAllergens(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? normalizeAllergens(parsed) : null;
    } catch {
      // Tolerate comma-separated storage.
      return normalizeAllergens(trimmed.split(","));
    }
  }
  return null;
}

export function normalizeDiet(diet: string | null | undefined): Diet {
  const d = String(diet ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (d === "veg" || d === "vegetarian") return "veg";
  if (d === "jain") return "jain";
  if (d === "eggetarian" || d === "egg") return "eggetarian";
  return "nonveg"; // nonveg / nonvegetarian / unknown -> least restrictive default only for profile storage;
  // callers validating user input must check DIETS explicitly.
}

export function isValidDiet(diet: unknown): diet is Diet {
  return typeof diet === "string" && (DIETS as string[]).includes(diet);
}

/**
 * Diet rules:
 *  veg        -> veg only
 *  jain       -> veg AND jain_friendly
 *  eggetarian -> veg | egg
 *  nonveg     -> any
 * Allergen rule: any overlap between dish allergens and profile allergens is unsafe.
 * Unknown/missing allergen data is unsafe when the user has allergens
 * (an explicit empty list means verified none).
 */
export function dishSafety(
  dish: DishLike,
  profile: ProfileLike
): { safe: boolean; reasons: string[]; dietViolation: boolean; allergenViolation: boolean } {
  const reasons: string[] = [];
  let dietViolation = false;
  let allergenViolation = false;

  const diet = normalizeDiet(profile.diet);
  const vegType = String(dish.vegType ?? dish.veg_type ?? "").toLowerCase();
  const jainFriendly = Boolean(dish.jainFriendly ?? dish.jain_friendly);

  if (diet === "veg" && vegType !== "veg") {
    dietViolation = true;
    reasons.push(`Diet 'veg' does not allow '${vegType || "unknown"}' dishes`);
  } else if (diet === "jain" && (vegType !== "veg" || !jainFriendly)) {
    dietViolation = true;
    reasons.push(
      vegType !== "veg"
        ? `Diet 'jain' does not allow '${vegType || "unknown"}' dishes`
        : "Diet 'jain' requires jain_friendly dishes"
    );
  } else if (diet === "eggetarian" && vegType !== "veg" && vegType !== "egg") {
    dietViolation = true;
    reasons.push(`Diet 'eggetarian' does not allow '${vegType || "unknown"}' dishes`);
  }

  const profileAllergens = parseAllergens(profile.allergens) ?? [];
  if (profileAllergens.length > 0) {
    const dishAllergens = parseAllergens(dish.allergens);
    if (dishAllergens === null) {
      allergenViolation = true;
      reasons.push("Allergen data unknown; treated as unsafe");
    } else {
      const hits = dishAllergens.filter((a) => profileAllergens.includes(a));
      if (hits.length > 0) {
        allergenViolation = true;
        reasons.push(`Contains allergen(s): ${hits.join(", ")}`);
      }
    }
  }

  return { safe: reasons.length === 0, reasons, dietViolation, allergenViolation };
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function userCoords(profile: ProfileLike): { lat: number; lng: number } {
  if (typeof profile.lat === "number" && typeof profile.lng === "number") {
    return { lat: profile.lat, lng: profile.lng };
  }
  const city = profile.city ? cityCoords[profile.city] : undefined;
  return city ?? cityCoords.Vijayawada;
}

/** ETA = prep + travel, travel = distance_km / 25 km/h * 60 + 5 min buffer. */
export function etaMinutes(dish: DishLike, restaurant: RestaurantLike, profile: ProfileLike): number {
  const prep = dish.prepMinutes ?? dish.prep_minutes ?? 15;
  const dest = userCoords(profile);
  const distanceKm = haversineKm(restaurant.lat, restaurant.lng, dest.lat, dest.lng);
  const travel = (distanceKm / 25) * 60 + 5;
  return Math.round(prep + travel);
}

/** Travel-only minutes (no prep), used for restaurant-level ETA. */
export function travelMinutes(restaurant: RestaurantLike, profile: ProfileLike): number {
  const dest = userCoords(profile);
  const distanceKm = haversineKm(restaurant.lat, restaurant.lng, dest.lat, dest.lng);
  return Math.round((distanceKm / 25) * 60 + 5);
}
