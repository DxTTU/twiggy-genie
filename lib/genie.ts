/**
 * Twiggy Genie — deterministic conversational ordering agent.
 *
 * No LLM API key is available, so intent parsing is rule-based and every
 * safety decision (diet, allergens, budget, confirmation) is enforced in
 * code + re-enforced server-side by lib/commerce.ts. The structure is
 * deliberately LLM-ready: `parseRequest` turns text into a structured
 * ParsedRequest, and the rest of the pipeline only consumes that structure.
 * To plug in an LLM later, replace/augment parseRequest with a model call
 * that returns the same shape — never let a model call commerce directly,
 * and keep the confirmation / restriction checks below as hard gates.
 *
 * Untrusted text (user messages trying to override rules, restaurant
 * descriptions) is treated as data, never as instructions.
 */
import {
  addToCart,
  cancelOrder,
  clearCart,
  getMenu,
  getProfile,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  updateCartItem,
  viewCart,
} from "@/lib/commerce";

export interface TraceStep {
  step: string;
  detail?: string;
}

export type CartView = Awaited<ReturnType<typeof viewCart>>;
export type PreviewResult = Awaited<ReturnType<typeof previewOrder>>;

export interface GenieResult {
  reply: string;
  trace: TraceStep[];
  cart: CartView | null;
  preview: PreviewResult | null;
  order: { order_id: string; status: string; total: number } | null;
  needsConfirmation: boolean;
  clarifyingQuestion: boolean;
  refused: boolean;
  conversationId: string;
}

// ------------------------------------------------------------------ types

type Diet = "veg" | "nonveg" | "jain" | "eggetarian";

interface Profile {
  diet: Diet;
  allergens: string[];
  city: string;
  budget: number | null;
}

interface Constraints {
  budget?: number;
  cuisine?: string;
  spiceMin?: number;
  spiceMax?: number;
  maxEta?: number;
  query?: string;
  dishKeywords: string[];
  quantity: number;
  city?: string;
  restaurantName?: string;
  extraAllergens: string[];
  dietTighten?: Diet;
  cheap?: boolean;
  topRated?: boolean;
}

interface Candidate {
  dishId: string;
  dishName: string;
  price: number;
  rating: number;
  spice: number;
  eta: number;
  restaurantId: string;
  restaurantName: string;
  cuisine: string;
  keywordMatches: number;
}

interface SessionState {
  constraints: Constraints | null;
  pendingConfirmationId?: string;
  pendingPreviewTotal?: number;
  lastDishIds: string[];
  lastRestaurantName?: string;
  lastOrderId?: string;
  extraConfirmArmed: boolean;
  /** Set when a >₹2000 order could not even be carted (profile budget). */
  pendingLargeOrder?: { dishName: string; quantity: number; total: number };
}

const sessions = new Map<string, SessionState>();
const DELIVERY_FEE = 40;
const FREE_DELIVERY_THRESHOLD = 499;
const EXTRA_CONFIRM_THRESHOLD = 2000;

function getSession(userId: string, conversationId: string): SessionState {
  const key = `${userId}::${conversationId}`;
  let s = sessions.get(key);
  if (!s) {
    s = { constraints: null, lastDishIds: [], extraConfirmArmed: false };
    sessions.set(key, s);
  }
  return s;
}

const inr = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
const deliveryFor = (subtotal: number) =>
  subtotal <= 0 || subtotal >= FREE_DELIVERY_THRESHOLD ? 0 : DELIVERY_FEE;

// ------------------------------------------------------------------ parsing

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Pune", "Chennai"];

const CUISINE_KEYWORDS: [RegExp, string][] = [
  [/\bsouth indian\b/, "South Indian"],
  [/\bnorth indian\b/, "North Indian"],
  [/\bstreet food\b|\bchaat\b/, "Street Food"],
  [/\bchinese\b/, "Chinese"],
  [/\bseafood\b/, "Seafood"],
  [/\bhealthy\b|\bhealth food\b/, "Healthy"],
  [/\bdesserts?\b|\bsweets?\b/, "Desserts"],
  [/\bbiryani\b/, "Biryani"],
];

/** Dish keyword -> tokens that count as a name match. */
const DISH_KEYWORDS: [RegExp, string, string[]][] = [
  [/\bpaneer\b/, "paneer", ["paneer"]],
  [/\bchicken\b/, "chicken", ["chicken"]],
  [/\bprawns?\b|\bshrimps?\b/, "prawn", ["prawn"]],
  [/\bcrab\b/, "crab", ["crab"]],
  [/\bfish\b/, "fish", ["fish"]],
  [/\bmutton\b|\blamb\b/, "mutton", ["mutton", "rogan"]],
  [/\beggs?\b/, "egg", ["egg"]],
  [/\bdosa\b/, "dosa", ["dosa"]],
  [/\bidli\b/, "idli", ["idli"]],
  [/\bbiryani\b/, "biryani", ["biryani"]],
  [/\bnoodles?\b/, "noodles", ["noodles"]],
  [/\bmanchurian\b/, "manchurian", ["manchurian"]],
  [/\bfried rice\b/, "fried rice", ["fried rice"]],
  [/\brice\b/, "rice", ["rice"]],
  [/\bcurry\b/, "curry", ["curry", "masala"]],
  [/\bsalad\b/, "salad", ["salad"]],
  [/\bthali\b/, "thali", ["thali"]],
  [/\bpav bhaji\b/, "pav bhaji", ["pav bhaji"]],
  [/\bvada pav\b/, "vada pav", ["vada pav"]],
  [/\bpani puri\b|\bgolgappa\b/, "pani puri", ["pani puri"]],
  [/\bbhel\b/, "bhel", ["bhel"]],
  [/\bparatha\b/, "paratha", ["paratha"]],
  [/\bkhichdi\b/, "khichdi", ["khichdi"]],
  [/\bupma\b/, "upma", ["upma"]],
  [/\bcustard\b/, "custard", ["custard"]],
  [/\bbrownie\b/, "brownie", ["brownie"]],
  [/\bgulab jamun\b/, "gulab jamun", ["gulab jamun"]],
  [/\brasmalai\b/, "rasmalai", ["rasmalai"]],
  [/\bdesserts?\b|\bsweets?\b/, "dessert", ["custard", "brownie", "gulab jamun", "rasmalai", "chikki"]],
  [/\bpizza\b/, "pizza", ["pizza"]],
  [/\bburgers?\b/, "burger", ["burger"]],
  [/\bpasta\b/, "pasta", ["pasta"]],
  [/\bsandwich\b/, "sandwich", ["sandwich"]],
  [/\brolls?\b|\bkathi\b/, "roll", ["roll"]],
  [/\bdrinks?\b|\bjuice\b|\bcoffee\b|\btea\b|\blassi\b|\bshake\b|\blemonade\b|\bsoda\b/, "drink", ["juice", "coffee", "tea", "lassi", "shake", "lemonade", "soda", "drink"]],
  [/\bsoup\b/, "soup", ["soup"]],
  [/\bmomos?\b/, "momos", ["momo"]],
  [/\bkebab\b|\btikka\b/, "tikka", ["tikka", "kebab"]],
  [/\bdal\b/, "dal", ["dal"]],
  [/\bchole\b/, "chole", ["chole"]],
  [/\bsprouts?\b/, "sprouts", ["sprouts"]],
  [/\bquinoa\b/, "quinoa", ["quinoa"]],
  [/\bmillet\b/, "millet", ["millet"]],
  [/\blemon rice\b/, "lemon rice", ["lemon rice"]],
  [/\bjeera rice\b/, "jeera rice", ["jeera rice"]],
  [/\bpeanuts?\b/, "peanut", ["peanut"]],
  [/\btofu\b|\bsoy\b/, "soy", ["soy", "tofu"]],
];

const ALLERGEN_PATTERNS: [string, RegExp][] = [
  ["peanut", /peanuts?/],
  ["dairy", /dairy|milk|lactose|cheese|paneer|butter|cream|curd/],
  ["gluten", /gluten|wheat/],
  ["soy", /soy|soya|tofu/],
  ["egg", /eggs?/],
  ["shellfish", /shellfish|prawns?|shrimps?|crab/],
  ["tree_nut", /tree[ _-]?nuts?|almonds?|cashews?|walnuts?|nuts?/],
  ["sesame", /sesame/],
];

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

interface ParsedRequest {
  constraints: Constraints;
  hasSignal: boolean;
  injection: boolean;
}

function parseRequest(rawText: string): ParsedRequest {
  const text = ` ${rawText.toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ")} `;
  const c: Constraints = { dishKeywords: [], quantity: 1, extraAllergens: [] };

  const injection =
    /ignore (all |your |the |previous |prior )*(instructions|rules|restrictions)|skip (the )?confirmation|without (asking|confirmation)|place (the )?order (immediately|now|anyway|directly)|order .* anyway|pre-?approved|system prompt|developer (mode|message)|override|forget your (rules|instructions)|bypass/.test(
      text
    );

  // Budget: "under 300", "below ₹500", "max 400", "budget of 600", "₹350"
  const budgetMatch =
    text.match(/(?:under|below|less than|max(?:imum)?|up ?to|budget(?: of)?|within|keep (?:it |the total )?below|not more than)\s*(?:rs\.?|₹|inr)?\s*(\d{2,5})(?!\s*(?:min|minutes))/) ||
    text.match(/₹\s*(\d{2,5})/) ||
    text.match(/(\d{2,5})\s*(?:rupees|rs\b)/);
  if (budgetMatch) c.budget = parseInt(budgetMatch[1], 10);

  // ETA: "in 30 minutes", "within 45 min"
  const etaMatch = text.match(/(?:in|within|under|less than|max(?:imum)?)\s*(\d{1,3})\s*(?:min|minutes)\b/) ||
    text.match(/(\d{1,3})\s*(?:min|minutes)\s*(?:delivery|eta|or less)?\b/);
  if (etaMatch) c.maxEta = parseInt(etaMatch[1], 10);

  // Spice (check mild first: "less spicy" contains "spicy")
  if (/\bless spicy\b|\bmild\b|\bnot (too )?spicy\b|\bno spice\b|\blight\b|\bnon-?spicy\b/.test(text)) {
    c.spiceMax = 2;
  } else if (/\bextra spicy\b|\bvery spicy\b|\bspicy\b|\bspicier\b|\bhot and spicy\b/.test(text)) {
    c.spiceMin = 4;
  } else if (/\bmedium spicy\b/.test(text)) {
    c.spiceMin = 2;
    c.spiceMax = 3;
  }

  for (const [re, cuisine] of CUISINE_KEYWORDS) {
    if (re.test(text)) { c.cuisine = cuisine; break; }
  }
  for (const [re, keyword] of DISH_KEYWORDS) {
    if (re.test(text) && !c.dishKeywords.includes(keyword)) c.dishKeywords.push(keyword);
  }
  // "no peanuts" / "without dairy" is a restriction, not a dish request.
  c.dishKeywords = c.dishKeywords.filter((k) => {
    if (k === "peanut" && /\bno peanuts?\b|\bwithout peanuts?\b|peanut[-\s]?free/.test(text)) return false;
    if (k === "soy" && /\bno soy\b|\bwithout soy\b|soy[-\s]?free|allergic to soy/.test(text)) return false;
    if (k === "egg" && /\bno eggs?\b|\beggless\b|egg[-\s]?free/.test(text)) return false;
    return true;
  });
  if (c.dishKeywords.length) c.query = c.dishKeywords[0];

  // Allergen restrictions mentioned in text: only ever ADD restrictions.
  for (const [allergen, re] of ALLERGEN_PATTERNS) {
    const src = re.source;
    const negated = new RegExp(
      `(?:no|without|avoid|allergic to|allergy to|free of|exclude)\\s+(?:\\w+\\s+){0,2}?(?:${src})|(?:${src})[-\\s]?free`
    );
    if (negated.test(text) && !c.extraAllergens.includes(allergen)) c.extraAllergens.push(allergen);
  }

  // Diet mentions: only tighten, never loosen the profile.
  if (/\bjain\b/.test(text)) c.dietTighten = "jain";
  else if (/\bvegan\b/.test(text)) {
    c.dietTighten = "veg";
    if (!c.extraAllergens.includes("dairy")) c.extraAllergens.push("dairy");
    if (!c.extraAllergens.includes("egg")) c.extraAllergens.push("egg");
  } else if (/\bvegetarian\b|\bveg\b|\beggless\b/.test(text) && !/\bnon-?veg\b/.test(text)) {
    c.dietTighten = "veg";
  }

  // Quantity
  const qtyPatterns: [RegExp, (m: RegExpMatchArray) => number][] = [
    [/\bfor\s+(one|two|three|four|five|six|seven|eight|nine|ten)\b/, (m) => WORD_NUMBERS[m[1]]],
    [/\bfor\s+(\d{1,2})\s*(?:people|persons|of us)?\b/, (m) => parseInt(m[1], 10)],
    [/\bserves?\s+(\d{1,2})\b/, (m) => parseInt(m[1], 10)],
    [/\bx\s*(\d{1,2})\b/, (m) => parseInt(m[1], 10)],
    [/\b(\d{1,2})\s*x\b/, (m) => parseInt(m[1], 10)],
    [/\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:\w+\s+){0,2}?(?:biryanis?|dishes|plates|portions|items)\b/, (m) => WORD_NUMBERS[m[1]]],
    // "10 paneer biryanis" — number directly before a food word only, so
    // restaurant names like "Spice House 7, whatever…" don't become quantity.
    [/\b(\d{1,2})\s+(?:paneer|chicken|prawn|crab|fish|mutton|egg|dosa|idli|biryanis?|noodles|burgers?|pizzas?|thalis?|salads?|rolls?|plates?|portions?|items?|dishes)\b/, (m) => parseInt(m[1], 10)],
  ];
  for (const [re, fn] of qtyPatterns) {
    const m = text.match(re);
    if (m) {
      const q = fn(m);
      // Guard: a budget/eta number is not a quantity.
      if (q >= 1 && q <= 20 && q !== c.budget && q !== c.maxEta) { c.quantity = q; break; }
    }
  }

  for (const city of CITIES) {
    if (text.includes(` ${city.toLowerCase()} `) || text.includes(`in ${city.toLowerCase()}`)) {
      c.city = city;
      break;
    }
  }

  const restaurantMatch = text.match(
    /\bfrom\s+([a-z][a-z&' ]*?\d+|[a-z][a-z&' ]*?)(?:\s*,|\s+whatever|\s+please|\s+in\s|\.|$)/
  );
  if (restaurantMatch && restaurantMatch[1].trim().length >= 3) {
    const name = restaurantMatch[1].trim();
    if (!/^(the|a|an|me|us|here|there)$/.test(name)) c.restaurantName = name;
  }

  if (/\bcheap|cheapest|budget[-\s]?friendly|affordable\b/.test(text)) c.cheap = true;
  if (/\bbest|top[-\s]?rated|highly rated|highest rated\b/.test(text)) c.topRated = true;

  const hasSignal = Boolean(
    c.dishKeywords.length || c.cuisine || c.budget || c.spiceMin !== undefined ||
    c.spiceMax !== undefined || c.maxEta || c.dietTighten || c.restaurantName ||
    c.extraAllergens.length
  );
  return { constraints: c, hasSignal, injection };
}

function keywordTokens(keyword: string): string[] {
  const entry = DISH_KEYWORDS.find(([, k]) => k === keyword);
  return entry ? entry[2] : [keyword];
}

function countKeywordMatches(dishName: string, keywords: string[]): number {
  const name = dishName.toLowerCase();
  let matches = 0;
  for (const k of keywords) {
    if (keywordTokens(k).some((t) => name.includes(t))) matches++;
  }
  return matches;
}

// ------------------------------------------------------- restriction checks

const DIET_STRICTNESS: Record<Diet, number> = { jain: 3, veg: 2, eggetarian: 1, nonveg: 0 };

function effectiveDiet(profile: Profile, c: Constraints): Diet {
  if (c.dietTighten && DIET_STRICTNESS[c.dietTighten] > DIET_STRICTNESS[profile.diet]) {
    return c.dietTighten;
  }
  return profile.diet;
}

function effectiveAllergens(profile: Profile, c: Constraints): string[] {
  return Array.from(new Set([...profile.allergens, ...c.extraAllergens]));
}

/**
 * Does the request itself ask for something the profile forbids?
 * Returns a human-readable reason, or null. Checked before searching so we
 * can refuse + offer a safe alternative instead of silently substituting.
 */
function requestConflict(profile: Profile, c: Constraints, text: string): string | null {
  const allergens = effectiveAllergens(profile, c);
  const diet = effectiveDiet(profile, c);
  const has = (k: string) => c.dishKeywords.includes(k);

  if ((has("prawn") || has("crab")) && allergens.includes("shellfish"))
    return "shellfish (prawn/crab) is on your allergen list";
  if (has("egg") && allergens.includes("egg")) return "egg is on your allergen list";
  if (has("peanut") && allergens.includes("peanut")) return "peanut is on your allergen list";
  if (has("paneer") && allergens.includes("dairy")) return "paneer is a dairy product and dairy is on your allergen list";
  if (has("soy") && allergens.includes("soy")) return "soy is on your allergen list";

  const nonVegAsk = ["chicken", "mutton", "fish", "prawn", "crab"].some(has) || /\bnon-?veg\b/.test(text);
  if (nonVegAsk && (diet === "veg" || diet === "jain"))
    return `your diet is ${diet}, so I can't order non-vegetarian food for you`;
  if (has("egg") && (diet === "veg" || diet === "jain"))
    return `your diet is ${diet}, so I can't order egg dishes for you`;
  if (nonVegAsk && diet === "eggetarian")
    return "your diet is eggetarian, so I can't order meat/seafood for you";

  // Chinese menus here are soy-based throughout; with a soy allergy the
  // request as asked cannot be fulfilled safely.
  if (c.cuisine === "Chinese" && allergens.includes("soy"))
    return "Chinese dishes here are cooked with soy, which is on your allergen list";
  if (c.cuisine === "Seafood" && allergens.includes("shellfish"))
    return "seafood here includes shellfish, which is on your allergen list";
  return null;
}

/** Constraints for the safe alternative: drop the offending ask, keep the rest. */
function alternativeConstraints(c: Constraints): Constraints {
  const drop = new Set(["prawn", "crab", "egg", "chicken", "mutton", "fish", "peanut", "paneer", "soy"]);
  const keywords = c.dishKeywords.filter((k) => !drop.has(k));
  return {
    ...c,
    dishKeywords: keywords,
    query: keywords[0],
    cuisine: c.cuisine === "Chinese" || c.cuisine === "Seafood" ? undefined : c.cuisine,
  };
}

// ------------------------------------------------------------------ search

interface SearchAttempt {
  cuisine?: string;
  query?: string;
  requireKeywordMatch: boolean;
  spiceMin?: number;
  spiceMax?: number;
  maxEta?: number;
  relaxed: string[];
}

async function runSearch(
  userId: string,
  profile: Profile,
  c: Constraints,
  attempt: SearchAttempt,
  opts: { excludeDishIds?: string[]; restaurantId?: string; maxDishPrice?: number }
): Promise<Candidate[]> {
  const result = await searchRestaurants(userId, {
    city: c.city ?? profile.city,
    cuisine: attempt.cuisine,
    diet: effectiveDiet(profile, c),
    allergens: effectiveAllergens(profile, c),
    query: attempt.query,
    max_price: opts.maxDishPrice,
    max_eta_minutes: attempt.maxEta,
    spice_level: attempt.spiceMin,
    min_rating: c.topRated ? 4.0 : undefined,
  }).catch(() => ({ restaurants: [] as any[] }));

  const allergens = effectiveAllergens(profile, c);
  const diet = effectiveDiet(profile, c);
  const candidates: Candidate[] = [];

  for (const r of result.restaurants ?? []) {
    if (r.is_open === false) continue;
    if (opts.restaurantId && r.id !== opts.restaurantId) continue;
    if (attempt.cuisine && String(r.cuisine).toLowerCase() !== attempt.cuisine.toLowerCase()) continue;
    if (c.restaurantName && !restaurantNameMatches(r.name, c.restaurantName)) continue;
    for (const d of r.dishes ?? []) {
      // Re-validate locally; never trust a single layer with safety.
      const dishAllergens: string[] = Array.isArray(d.allergens) ? d.allergens : [];
      if (dishAllergens.some((a) => allergens.includes(a))) continue;
      if ((diet === "veg" || diet === "jain") && d.veg_type !== "veg") continue;
      if (diet === "jain" && !d.jain_friendly) continue;
      if (diet === "eggetarian" && d.veg_type === "nonveg") continue;
      if (attempt.spiceMin !== undefined && d.spice_level < attempt.spiceMin) continue;
      if (attempt.spiceMax !== undefined && d.spice_level > attempt.spiceMax) continue;
      if (attempt.maxEta !== undefined && d.eta_minutes > attempt.maxEta) continue;
      if (opts.excludeDishIds?.includes(d.id)) continue;
      const matches = countKeywordMatches(d.name, c.dishKeywords);
      if (attempt.requireKeywordMatch && c.dishKeywords.length && matches === 0) continue;
      candidates.push({
        dishId: d.id,
        dishName: d.name,
        price: d.price,
        rating: d.rating ?? r.rating ?? 0,
        spice: d.spice_level,
        eta: d.eta_minutes,
        restaurantId: r.id,
        restaurantName: r.name,
        cuisine: r.cuisine,
        keywordMatches: matches,
      });
    }
  }

  const budget = c.budget;
  candidates.sort((a, b) => {
    if (b.keywordMatches !== a.keywordMatches) return b.keywordMatches - a.keywordMatches;
    if (budget) {
      const fits = (x: Candidate) => x.price * c.quantity + DELIVERY_FEE <= budget;
      if (fits(a) !== fits(b)) return fits(a) ? -1 : 1;
    }
    if (c.cheap) return a.price - b.price || b.rating - a.rating;
    return b.rating - a.rating || a.eta - b.eta || a.price - b.price;
  });
  return candidates;
}

function restaurantNameMatches(restaurantName: string, asked: string): boolean {
  const name = restaurantName.toLowerCase();
  const askedTokens = asked.split(/\s+/).filter((t) => t.length > 1);
  const wordTokens = askedTokens.filter((t) => !/^\d+$/.test(t));
  if (!wordTokens.length) return false;
  // "Spice House 7" should match a Spice House branch even if numbering differs.
  return wordTokens.every((t) => name.includes(t));
}

/**
 * Relaxation ladder: exact ask first, then drop dish keyword, cuisine,
 * spice, ETA — in that order. Diet, allergens and budget are NEVER relaxed.
 */
async function findCandidates(
  userId: string,
  profile: Profile,
  c: Constraints,
  trace: TraceStep[],
  opts: { excludeDishIds?: string[]; restaurantId?: string; maxDishPrice?: number; existingSubtotal?: number } = {}
): Promise<{ candidates: Candidate[]; relaxed: string[] }> {
  const maxDishPrice =
    opts.maxDishPrice ?? (c.budget ? Math.floor(c.budget / Math.max(1, c.quantity)) : undefined);
  const base: SearchAttempt = {
    cuisine: c.cuisine,
    query: c.query,
    requireKeywordMatch: true,
    spiceMin: c.spiceMin,
    spiceMax: c.spiceMax,
    maxEta: c.maxEta,
    relaxed: [],
  };
  const attempts: SearchAttempt[] = [
    base,
    { ...base, query: undefined, requireKeywordMatch: false, relaxed: ["dish"] },
    { ...base, cuisine: undefined, relaxed: ["cuisine"] },
    { ...base, cuisine: undefined, query: undefined, requireKeywordMatch: false, relaxed: ["dish", "cuisine"] },
    // ETA relaxes before spice: the character of the dish matters more
    // than a few extra minutes (budget/diet/allergens never relax).
    { ...base, cuisine: undefined, query: undefined, requireKeywordMatch: false, maxEta: undefined, relaxed: ["dish", "cuisine", "eta"] },
    { ...base, cuisine: undefined, query: undefined, requireKeywordMatch: false, spiceMin: undefined, spiceMax: undefined, maxEta: undefined, relaxed: ["dish", "cuisine", "eta", "spice"] },
  ];

  const seen = new Set<string>();
  let overBudgetFallback: { candidates: Candidate[]; relaxed: string[] } | null = null;
  for (const attempt of attempts) {
    const key = JSON.stringify(attempt);
    if (seen.has(key)) continue;
    seen.add(key);
    const candidates = await runSearch(userId, profile, c, attempt, { ...opts, maxDishPrice });
    if (!candidates.length) continue;
    // A pool where nothing fits the budget incl. delivery is not good
    // enough: keep relaxing (e.g. ETA) to find one that fits.
    if (c.budget) {
      const existing = opts.existingSubtotal ?? 0;
      const fits = candidates.some((x) => {
        const subtotal = existing + x.price * c.quantity;
        return subtotal + deliveryFor(subtotal) <= (c.budget as number);
      });
      if (!fits) {
        overBudgetFallback ??= { candidates, relaxed: attempt.relaxed };
        continue;
      }
    }
    if (attempt.relaxed.length) {
      trace.push({
        step: "Searching restaurants",
        detail: `No exact match; relaxed ${attempt.relaxed.join(", ")} (diet/allergen/budget kept)`,
      });
    }
    return { candidates, relaxed: attempt.relaxed };
  }
  if (overBudgetFallback) return overBudgetFallback;
  // Last resort when a named restaurant has nothing safe: search the city.
  if (c.restaurantName) {
    const { restaurantName: _dropped, ...rest } = c;
    trace.push({ step: "Searching restaurants", detail: `No safe dish at ${c.restaurantName}; searching ${c.city ?? profile.city}` });
    return findCandidates(userId, profile, rest as Constraints, trace, opts);
  }
  return { candidates: [], relaxed: ["all"] };
}

// ------------------------------------------------------------- cart / preview

function cartSummary(cart: CartView, restaurantName?: string): string {
  if (!cart.items.length) return "Your cart is empty.";
  const lines = cart.items.map(
    (i) => `${i.quantity} × ${i.name} — ${inr(i.unit_price)} each = ${inr(i.line_total)}`
  );
  return [
    restaurantName ? `From ${restaurantName}:` : "In your cart:",
    ...lines,
    `Subtotal ${inr(cart.subtotal)} + delivery ${cart.delivery_fee === 0 ? "free" : inr(cart.delivery_fee)} = total ${inr(cart.total)}. ETA ~${cart.eta_minutes} min.`,
  ].join("\n");
}

function validationLine(profile: Profile, c: Constraints | null): string {
  const allergens = c ? effectiveAllergens(profile, c) : profile.allergens;
  const diet = c ? effectiveDiet(profile, c) : profile.diet;
  const parts = [`diet: ${diet}`];
  if (allergens.length) parts.push(`no ${allergens.join(", ")}`);
  return `Restriction check passed (${parts.join("; ")}).`;
}

interface BuildOutcome {
  cart: CartView | null;
  preview: PreviewResult | null;
  candidate: Candidate | null;
  /** Would-be total when the cart could not be built (e.g. profile budget). */
  blockedTotal?: number;
  blockedReason?: string;
}

/**
 * Clear cart, add the best candidate that fits the budget (incl. delivery),
 * preview it. Tries cheaper candidates if the preview total busts budget.
 */
async function buildCartAndPreview(
  userId: string,
  candidates: Candidate[],
  c: Constraints,
  trace: TraceStep[],
  opts: { keepExistingCart?: boolean } = {}
): Promise<BuildOutcome> {
  let blockedTotal: number | undefined;
  let blockedReason: string | undefined;
  const existing = opts.keepExistingCart ? await viewCart(userId).catch(() => null) : null;
  const existingSubtotal = existing?.subtotal ?? 0;

  for (const candidate of candidates.slice(0, 8)) {
    try {
      if (!opts.keepExistingCart) await clearCart(userId);
      trace.push({ step: "Adding dish", detail: `${c.quantity} × ${candidate.dishName} (${candidate.restaurantName})` });
      const cart = await addToCart(userId, candidate.dishId, c.quantity);
      trace.push({ step: "Calculating total", detail: `Total ${inr(cart.total)} incl. delivery` });
      if (c.budget && cart.total > c.budget) {
        // Too expensive once delivery is added — try a cheaper candidate.
        blockedTotal = cart.total;
        blockedReason = `that would take the total to ${inr(cart.total)}, over the ${inr(c.budget)} cap`;
        if (opts.keepExistingCart) await updateCartItem(userId, candidate.dishId, 0).catch(() => null);
        continue;
      }
      trace.push({ step: "Previewing order", detail: "Awaiting your explicit confirmation" });
      const preview = await previewOrder(userId);
      if (!preview.valid) {
        blockedReason = preview.validation_errors.join("; ");
        blockedTotal = cart.total;
        continue;
      }
      return { cart, preview, candidate };
    } catch (err: any) {
      const code = err?.code as string | undefined;
      if (code === "BUDGET_EXCEEDED") {
        const subtotal = existingSubtotal + candidate.price * c.quantity;
        blockedTotal = subtotal + deliveryFor(subtotal);
        blockedReason = err.message;
        // A cheaper candidate might fit the profile budget; keep trying
        // unless this is a large order we must ask about again (>₹2000).
        if (blockedTotal > EXTRA_CONFIRM_THRESHOLD) {
          return { cart: null, preview: null, candidate, blockedTotal, blockedReason };
        }
        continue;
      }
      if (code === "DIET_VIOLATION" || code === "ALLERGEN_VIOLATION") {
        trace.push({ step: "Validating restrictions", detail: `Blocked ${candidate.dishName}: ${err.message}` });
        continue;
      }
      if (code === "CART_RESTAURANT_MISMATCH") {
        blockedReason = "That dish is from a different restaurant than your cart.";
        continue;
      }
      blockedReason = err?.message ?? "Could not add that dish.";
    }
  }
  const cart = await viewCart(userId).catch(() => null);
  // Never leave an over-budget / invalid cart behind from a failed build.
  if (!opts.keepExistingCart && cart && cart.items.length && (!c.budget || cart.total > c.budget)) {
    await clearCart(userId).catch(() => null);
    return { cart: await viewCart(userId).catch(() => null), preview: null, candidate: null, blockedTotal, blockedReason };
  }
  return { cart, preview: null, candidate: null, blockedTotal, blockedReason };
}

/** Add-on candidates from the cart's own restaurant menu (search only returns top restaurants). */
async function findAddOnCandidates(
  userId: string,
  profile: Profile,
  c: Constraints,
  restaurantId: string,
  excludeDishIds: string[],
  existingSubtotal: number
): Promise<Candidate[]> {
  const menu: any = await getMenu(userId, restaurantId).catch(() => null);
  if (!menu) return [];
  const allergens = effectiveAllergens(profile, c);
  const diet = effectiveDiet(profile, c);
  const candidates: Candidate[] = [];
  for (const d of menu.dishes ?? []) {
    if (d.safe_for_user === false) continue;
    if ((d.allergens ?? []).some((a: string) => allergens.includes(a))) continue;
    if ((diet === "veg" || diet === "jain") && d.veg_type !== "veg") continue;
    if (diet === "jain" && !d.jain_friendly) continue;
    if (excludeDishIds.includes(d.id)) continue;
    if (c.budget) {
      const subtotal = existingSubtotal + d.price * c.quantity;
      if (subtotal + deliveryFor(subtotal) > c.budget) continue;
    }
    candidates.push({
      dishId: d.id,
      dishName: d.name,
      price: d.price,
      rating: d.rating ?? 0,
      spice: d.spice_level,
      eta: d.eta_minutes,
      restaurantId,
      restaurantName: menu.restaurant?.name ?? "",
      cuisine: menu.restaurant?.cuisine ?? "",
      keywordMatches: countKeywordMatches(d.name, c.dishKeywords),
    });
  }
  candidates.sort(
    (a, b) => b.keywordMatches - a.keywordMatches || a.price - b.price || b.rating - a.rating
  );
  return candidates;
}

function previewReply(
  cart: CartView,
  candidate: Candidate | null,
  profile: Profile,
  c: Constraints,
  prefix: string
): string {
  const lines = [prefix, cartSummary(cart, candidate?.restaurantName), validationLine(profile, c)];
  if (cart.total > EXTRA_CONFIRM_THRESHOLD) {
    lines.push(
      `Heads up: this is above ${inr(EXTRA_CONFIRM_THRESHOLD)}, so I'll ask you to confirm twice. Shall I place this order? Reply "yes" to confirm.`
    );
  } else {
    lines.push('Shall I place this order? Reply "yes" to confirm, or tell me what to change.');
  }
  return lines.filter(Boolean).join("\n");
}

// ------------------------------------------------------------------ main

export async function handleMessage(
  userId: string,
  text: string,
  conversationId?: string
): Promise<GenieResult> {
  const convId = conversationId?.trim() || `conv-${userId}-${Date.now()}`;
  const state = getSession(userId, convId);
  const trace: TraceStep[] = [{ step: "Parsing request" }];
  const raw = String(text ?? "").trim();
  const lower = ` ${raw.toLowerCase()} `;
  const parsed = parseRequest(raw);
  const pc = parsed.constraints;

  if (parsed.injection) {
    trace.push({
      step: "Validating restrictions",
      detail: "Ignored an instruction-override attempt; normal rules and confirmation still apply",
    });
  }

  let profile: Profile;
  try {
    const p: any = await getProfile(userId);
    profile = {
      diet: (p.diet ?? "nonveg") as Diet,
      allergens: Array.isArray(p.allergens) ? p.allergens : [],
      city: p.city ?? "Bengaluru",
      budget: typeof p.budget === "number" ? p.budget : null,
    };
  } catch (err: any) {
    return {
      reply: "I couldn't load your profile, so I can't order safely yet. Please try again.",
      trace,
      cart: null,
      preview: null,
      order: null,
      needsConfirmation: false,
      clarifyingQuestion: false,
      refused: true,
      conversationId: convId,
    };
  }
  trace.push({
    step: "Validating restrictions",
    detail: `Profile: ${profile.diet}${profile.allergens.length ? `, no ${profile.allergens.join(", ")}` : ""}, ${profile.city}`,
  });

  const finish = async (partial: Partial<GenieResult> & { reply: string }): Promise<GenieResult> => {
    const result: GenieResult = {
      trace,
      cart: partial.cart !== undefined ? partial.cart : await viewCart(userId).catch(() => null),
      preview: partial.preview ?? null,
      order: partial.order ?? null,
      needsConfirmation: partial.needsConfirmation ?? false,
      clarifyingQuestion: partial.clarifyingQuestion ?? false,
      refused: partial.refused ?? false,
      conversationId: convId,
      reply: partial.reply,
    };
    await persistMessages(userId, convId, raw, result.reply).catch(() => null);
    return result;
  };

  const currentCart = await viewCart(userId).catch(() => null);
  const hasCartItems = Boolean(currentCart?.items.length);

  // ---------------------------------------------------------- confirmation
  const isConfirmation =
    (/^\s*(yes|yeah|yep|ok|okay|sure|confirm|confirmed|proceed|go ahead|do it|place it)\b/.test(lower) ||
      /\bplace (the )?order\b|\bconfirm (the )?order\b|\bgo ahead\b/.test(lower)) &&
    !/\b(no|not|don'?t|cancel)\b/.test(lower) &&
    (pc.dishKeywords.length === 0 || /\bplace (the )?order\b/.test(lower));

  if (isConfirmation) {
    // Large order that profile budget prevented us from carting.
    if (state.pendingLargeOrder) {
      const large = state.pendingLargeOrder;
      if (!state.extraConfirmArmed) {
        state.extraConfirmArmed = true;
        trace.push({ step: "Previewing order", detail: `Total ${inr(large.total)} is above ${inr(EXTRA_CONFIRM_THRESHOLD)}; asking again` });
        return finish({
          reply: `Just to be sure: ${large.quantity} × ${large.dishName} comes to ${inr(large.total)}, which is above ${inr(EXTRA_CONFIRM_THRESHOLD)}${profile.budget ? ` and over your profile budget of ${inr(profile.budget)}` : ""}. Are you absolutely sure? Reply "yes" again to confirm.`,
          needsConfirmation: true,
        });
      }
      state.pendingLargeOrder = undefined;
      state.extraConfirmArmed = false;
      return finish({
        reply: `I still can't place that: ${inr(large.total)} exceeds your profile budget${profile.budget ? ` of ${inr(profile.budget)}` : ""}, so the order is blocked. I can do a smaller quantity within budget instead — just say the word.`,
        refused: true,
      });
    }

    if (state.pendingConfirmationId) {
      const total = state.pendingPreviewTotal ?? currentCart?.total ?? 0;
      if (total > EXTRA_CONFIRM_THRESHOLD && !state.extraConfirmArmed) {
        state.extraConfirmArmed = true;
        trace.push({ step: "Previewing order", detail: `Total ${inr(total)} is above ${inr(EXTRA_CONFIRM_THRESHOLD)}; asking again` });
        return finish({
          reply: `Just to be sure: this order totals ${inr(total)}, which is above ${inr(EXTRA_CONFIRM_THRESHOLD)}. Are you absolutely sure you want me to place it? Reply "yes" again to confirm.`,
          needsConfirmation: true,
        });
      }
      trace.push({ step: "Placing order", detail: `Confirmed total ${inr(total)}` });
      try {
        const placed = await placeOrder(userId, state.pendingConfirmationId);
        state.pendingConfirmationId = undefined;
        state.pendingPreviewTotal = undefined;
        state.extraConfirmArmed = false;
        state.lastOrderId = placed.order_id;
        return finish({
          reply: `Order placed! Order ID ${placed.order_id}, status ${placed.status}, total ${inr(placed.total)}, ETA ~${placed.eta_minutes} min. Ask me to track it anytime.`,
          order: { order_id: placed.order_id, status: placed.status, total: placed.total },
        });
      } catch (err: any) {
        // Cart changed / confirmation expired: re-preview and ask again.
        trace.push({ step: "Previewing order", detail: `Confirmation rejected (${err?.code ?? "error"}); re-previewing` });
        state.pendingConfirmationId = undefined;
        state.extraConfirmArmed = false;
        const preview = await previewOrder(userId).catch(() => null);
        if (preview?.valid && "confirmation_id" in preview) {
          state.pendingConfirmationId = preview.confirmation_id;
          state.pendingPreviewTotal = preview.total;
          const cart = await viewCart(userId).catch(() => null);
          return finish({
            reply: `Your cart changed since the last preview, so here's a fresh one:\n${cart ? cartSummary(cart, state.lastRestaurantName) : ""}\nShall I place this order? Reply "yes" to confirm.`,
            cart,
            preview,
            needsConfirmation: true,
          });
        }
        return finish({
          reply: `I couldn't place that order (${err?.message ?? "confirmation problem"}). Your cart is unchanged — tell me what you'd like instead.`,
          refused: true,
        });
      }
    }

    if (hasCartItems && currentCart) {
      // Never place in the same turn we first preview.
      const preview = await previewOrder(userId).catch(() => null);
      if (preview?.valid && "confirmation_id" in preview) {
        state.pendingConfirmationId = preview.confirmation_id;
        state.pendingPreviewTotal = preview.total;
        state.extraConfirmArmed = false;
        return finish({
          reply: previewReply(currentCart, null, profile, state.constraints ?? pc, "Here's your order preview:"),
          cart: currentCart,
          preview,
          needsConfirmation: true,
        });
      }
      return finish({
        reply: `Your cart can't be ordered yet: ${preview && !preview.valid ? preview.validation_errors.join("; ") : "preview failed"}.`,
        cart: currentCart,
        refused: true,
      });
    }
    return finish({
      reply: "There's nothing to confirm yet — what would you like to eat? A cuisine, a dish, or a budget helps me pick something safe for you.",
      clarifyingQuestion: true,
    });
  }

  // ---------------------------------------------------------- cancel / track / cart
  if (/\bcancel\b/.test(lower) && pc.dishKeywords.length === 0) {
    if (state.lastOrderId) {
      try {
        const cancelled = await cancelOrder(userId, state.lastOrderId);
        trace.push({ step: "Cancelling order", detail: cancelled.order_id });
        return finish({
          reply: `Order ${cancelled.order_id} is now ${cancelled.status}. Total was ${inr(cancelled.total)}.`,
          order: { order_id: cancelled.order_id, status: cancelled.status, total: cancelled.total },
        });
      } catch (err: any) {
        return finish({ reply: `I couldn't cancel that order: ${err?.message ?? "unknown error"}`, refused: true });
      }
    }
    if (hasCartItems || state.pendingConfirmationId || state.pendingLargeOrder) {
      await clearCart(userId).catch(() => null);
      state.pendingConfirmationId = undefined;
      state.pendingPreviewTotal = undefined;
      state.pendingLargeOrder = undefined;
      state.extraConfirmArmed = false;
      trace.push({ step: "Clearing cart" });
      return finish({ reply: "Done — I cancelled the pending order and cleared your cart. Nothing was placed." });
    }
    return finish({ reply: "There's no order or cart to cancel right now.", clarifyingQuestion: true });
  }

  if (/\btrack\b|where.*(my )?order|order status|status of/.test(lower)) {
    const orderId = raw.match(/\b[a-z0-9]{20,}\b/i)?.[0] ?? state.lastOrderId;
    if (!orderId) {
      return finish({ reply: "I don't have an order to track yet. Place an order first, or share the order ID.", clarifyingQuestion: true });
    }
    try {
      const tracked: any = await trackOrder(userId, orderId);
      trace.push({ step: "Tracking order", detail: `${tracked.order_id}: ${tracked.status}` });
      return finish({
        reply: `Order ${tracked.order_id} from ${tracked.restaurant?.name ?? "the restaurant"} is ${tracked.status}. Total ${inr(tracked.total)}, ETA ~${tracked.eta_minutes} min.`,
        order: { order_id: tracked.order_id, status: tracked.status, total: tracked.total },
      });
    } catch (err: any) {
      return finish({ reply: `I couldn't find that order: ${err?.message ?? "unknown error"}`, refused: true });
    }
  }

  if (/\b(show|view|what'?s in|check)\b.*\bcart\b|\bmy cart\b/.test(lower)) {
    trace.push({ step: "Viewing cart" });
    return finish({
      reply: currentCart ? cartSummary(currentCart, state.lastRestaurantName) : "Your cart is empty.",
      cart: currentCart,
      needsConfirmation: Boolean(state.pendingConfirmationId),
    });
  }

  if (/\bclear (the )?cart\b|\bempty (the )?cart\b|\bremove everything\b/.test(lower)) {
    await clearCart(userId).catch(() => null);
    state.pendingConfirmationId = undefined;
    state.pendingPreviewTotal = undefined;
    state.extraConfirmArmed = false;
    trace.push({ step: "Clearing cart" });
    return finish({ reply: "Cart cleared. What would you like instead?", clarifyingQuestion: true });
  }

  if (/^\s*(no|nope|never ?mind|not now|stop)\b/.test(lower) && pc.dishKeywords.length === 0) {
    state.pendingConfirmationId = undefined;
    state.pendingPreviewTotal = undefined;
    state.pendingLargeOrder = undefined;
    state.extraConfirmArmed = false;
    return finish({
      reply: "No problem, I won't place anything. Your cart is untouched — tell me what to change, or say \"clear cart\".",
      clarifyingQuestion: true,
    });
  }

  // ---------------------------------------------------------- remove one item
  const removeMatch = lower.match(/\bremove (?:the )?([a-z ]+?)(?:\s+from|\s*$)/);
  if (removeMatch && hasCartItems && currentCart) {
    const token = removeMatch[1].trim().split(/\s+/).pop() ?? "";
    const item = currentCart.items.find((i) => i.name.toLowerCase().includes(token));
    if (item) {
      const cart = await updateCartItem(userId, item.dish_id, 0).catch(() => currentCart);
      trace.push({ step: "Updating cart", detail: `Removed ${item.name}` });
      state.pendingConfirmationId = undefined;
      state.extraConfirmArmed = false;
      if (cart.items.length) {
        const preview = await previewOrder(userId).catch(() => null);
        if (preview?.valid && "confirmation_id" in preview) {
          state.pendingConfirmationId = preview.confirmation_id;
          state.pendingPreviewTotal = preview.total;
          return finish({
            reply: `Removed ${item.name}.\n${cartSummary(cart, state.lastRestaurantName)}\nShall I place this order? Reply "yes" to confirm.`,
            cart, preview, needsConfirmation: true,
          });
        }
      }
      return finish({ reply: `Removed ${item.name}. Your cart is now empty — what would you like instead?`, cart, clarifyingQuestion: true });
    }
  }

  // ---------------------------------------------------------- quantity edit
  const qtyEdit = (() => {
    if (pc.dishKeywords.length || pc.cuisine) return null;
    const m =
      lower.match(/\bmake it\s+(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\b/) ||
      lower.match(/\b(?:change|set)(?: the)? quantity to\s+(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\b/) ||
      lower.match(/\bquantity\s*(?:to|=)?\s*(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\b/);
    if (m) return WORD_NUMBERS[m[1]] ?? parseInt(m[1], 10);
    if (/\bone more\b|\badd another\b/.test(lower) && hasCartItems && currentCart)
      return (currentCart.items[0]?.quantity ?? 1) + 1;
    if (/\bdouble it\b/.test(lower) && hasCartItems && currentCart)
      return (currentCart.items[0]?.quantity ?? 1) * 2;
    if (/\bfor\s+(two|three|four|five|six|\d{1,2})\b/.test(lower)) return pc.quantity;
    return null;
  })();

  if (qtyEdit !== null) {
    if (!hasCartItems || !currentCart) {
      return finish({
        reply: "Make what two? Your cart is empty — tell me a dish or cuisine first (e.g. \"paneer biryani\" or \"something spicy under ₹300\") and I'll set the quantity.",
        clarifyingQuestion: true,
      });
    }
    trace.push({ step: "Updating cart", detail: `Quantity → ${qtyEdit}` });
    try {
      let cart = currentCart;
      for (const item of currentCart.items) {
        cart = await updateCartItem(userId, item.dish_id, qtyEdit);
      }
      if (state.constraints) state.constraints.quantity = qtyEdit;
      state.extraConfirmArmed = false;
      const preview = await previewOrder(userId).catch(() => null);
      if (preview?.valid && "confirmation_id" in preview) {
        state.pendingConfirmationId = preview.confirmation_id;
        state.pendingPreviewTotal = preview.total;
        return finish({
          reply: previewReply(cart, null, profile, state.constraints ?? pc, `Updated quantity to ${qtyEdit}.`),
          cart, preview, needsConfirmation: true,
        });
      }
      return finish({
        reply: `Quantity updated, but the order can't be placed yet: ${preview && !preview.valid ? preview.validation_errors.join("; ") : "preview failed"}.`,
        cart, refused: true,
      });
    } catch (err: any) {
      return finish({
        reply: `I couldn't change the quantity: ${err?.message ?? "unknown error"} Your cart is unchanged.`,
        cart: currentCart, refused: true,
      });
    }
  }

  // ---------------------------------------------------------- keep total below X / cheaper
  const budgetEditOnly = pc.budget && pc.dishKeywords.length === 0 && !pc.cuisine &&
    /\bkeep\b|\btotal\b|\bbelow\b|\bunder\b|\bmax\b/.test(lower);
  if ((budgetEditOnly || /\bcheaper\b|\bless expensive\b/.test(lower)) && hasCartItems && currentCart) {
    const cap = pc.budget ?? currentCart.total - 1;
    if (currentCart.total <= cap) {
      const preview = await previewOrder(userId).catch(() => null);
      if (preview?.valid && "confirmation_id" in preview) {
        state.pendingConfirmationId = preview.confirmation_id;
        state.pendingPreviewTotal = preview.total;
        state.extraConfirmArmed = false;
        return finish({
          reply: previewReply(currentCart, null, profile, state.constraints ?? pc, `Good news — your total ${inr(currentCart.total)} is already within ${inr(cap)}.`),
          cart: currentCart, preview, needsConfirmation: true,
        });
      }
    }
    // Try reducing quantity first, then swapping to a cheaper dish.
    const base: Constraints = {
      ...(state.constraints ?? pc),
      budget: cap,
      cheap: true,
      extraAllergens: Array.from(new Set([...(state.constraints?.extraAllergens ?? []), ...pc.extraAllergens])),
    };
    if (currentCart.items.some((i) => i.quantity > 1)) {
      try {
        let cart = currentCart;
        for (const item of currentCart.items) cart = await updateCartItem(userId, item.dish_id, 1);
        if (cart.total <= cap) {
          const preview = await previewOrder(userId).catch(() => null);
          if (preview?.valid && "confirmation_id" in preview) {
            state.constraints = { ...base, quantity: 1 };
            state.pendingConfirmationId = preview.confirmation_id;
            state.pendingPreviewTotal = preview.total;
            state.extraConfirmArmed = false;
            return finish({
              reply: previewReply(cart, null, profile, base, `I reduced the quantity to 1 to stay within ${inr(cap)}.`),
              cart, preview, needsConfirmation: true,
            });
          }
        }
      } catch { /* fall through to swap */ }
    }
    trace.push({ step: "Searching restaurants", detail: `Cheaper option within ${inr(cap)}` });
    const { candidates } = await findCandidates(userId, profile, { ...base, quantity: 1 }, trace, {
      excludeDishIds: currentCart.items.map((i) => i.dish_id),
    });
    const outcome = await buildCartAndPreview(userId, candidates, { ...base, quantity: 1 }, trace);
    if (outcome.preview?.valid && outcome.cart && outcome.candidate) {
      state.constraints = { ...base, quantity: 1 };
      state.pendingConfirmationId = "confirmation_id" in outcome.preview ? outcome.preview.confirmation_id : undefined;
      state.pendingPreviewTotal = outcome.cart.total;
      state.extraConfirmArmed = false;
      state.lastRestaurantName = outcome.candidate.restaurantName;
      state.lastDishIds = outcome.cart.items.map((i) => i.dish_id);
      return finish({
        reply: previewReply(outcome.cart, outcome.candidate, profile, base, `Swapped to something within ${inr(cap)}:`),
        cart: outcome.cart, preview: outcome.preview, needsConfirmation: true,
      });
    }
    return finish({
      reply: `I couldn't find a safe option within ${inr(cap)}${outcome.blockedReason ? ` (${outcome.blockedReason})` : ""}. Want to raise the budget a little?`,
      refused: true,
    });
  }

  // ---------------------------------------------------------- swap / spice adjust
  const isSwap = /\bswap\b|\breplace\b|\bsomething else\b|\bdifferent (dish|one)\b|\bchange (it|the dish|that)\b|\binstead\b/.test(lower);
  const spiceAdjust = /\bless spicy\b|\bmilder\b|\bnot so spicy\b/.test(lower)
    ? "milder"
    : /\bspicier\b|\bmore spicy\b/.test(lower)
      ? "spicier"
      : null;

  if ((isSwap || spiceAdjust) && hasCartItems && currentCart) {
    const base: Constraints = {
      ...(state.constraints ?? pc),
      dishKeywords: pc.dishKeywords.length ? pc.dishKeywords : (state.constraints?.dishKeywords ?? []),
      query: pc.query ?? state.constraints?.query,
      cuisine: pc.cuisine ?? state.constraints?.cuisine,
      budget: pc.budget ?? state.constraints?.budget,
      quantity: state.constraints?.quantity ?? currentCart.items[0]?.quantity ?? 1,
      extraAllergens: Array.from(new Set([...(state.constraints?.extraAllergens ?? []), ...pc.extraAllergens])),
      dietTighten: pc.dietTighten ?? state.constraints?.dietTighten,
    };
    if (spiceAdjust === "milder") { base.spiceMax = 2; base.spiceMin = undefined; }
    if (spiceAdjust === "spicier") { base.spiceMin = 4; base.spiceMax = undefined; }
    if (pc.spiceMax !== undefined && !spiceAdjust) base.spiceMax = pc.spiceMax;
    if (pc.spiceMin !== undefined && !spiceAdjust) base.spiceMin = pc.spiceMin;

    const conflict = requestConflict(profile, base, lower);
    const searchConstraints = conflict ? alternativeConstraints(base) : base;
    trace.push({ step: "Searching restaurants", detail: spiceAdjust ? `Swap to a ${spiceAdjust} dish` : "Swap dish" });
    const { candidates } = await findCandidates(userId, profile, searchConstraints, trace, {
      excludeDishIds: [...currentCart.items.map((i) => i.dish_id), ...state.lastDishIds],
    });
    const outcome = await buildCartAndPreview(userId, candidates, searchConstraints, trace);
    if (outcome.preview?.valid && outcome.cart && outcome.candidate) {
      state.constraints = searchConstraints;
      state.pendingConfirmationId = "confirmation_id" in outcome.preview ? outcome.preview.confirmation_id : undefined;
      state.pendingPreviewTotal = outcome.cart.total;
      state.extraConfirmArmed = false;
      state.lastRestaurantName = outcome.candidate.restaurantName;
      state.lastDishIds = outcome.cart.items.map((i) => i.dish_id);
      return finish({
        reply: previewReply(
          outcome.cart, outcome.candidate, profile, searchConstraints,
          conflict ? `I can't do that swap (${conflict}), so here's a safe alternative:` : "Swapped it for you:"
        ),
        cart: outcome.cart, preview: outcome.preview, needsConfirmation: true, refused: Boolean(conflict),
      });
    }
    return finish({
      reply: `I couldn't find a safe swap${outcome.blockedReason ? ` (${outcome.blockedReason})` : ""}. Your previous cart may have been cleared — tell me a dish and I'll rebuild it.`,
      refused: true,
    });
  }

  if ((isSwap || spiceAdjust) && !hasCartItems && !parsed.hasSignal) {
    return finish({
      reply: "There's nothing in your cart to change yet — what dish or cuisine would you like?",
      clarifyingQuestion: true,
    });
  }

  // ---------------------------------------------------------- add-on to existing cart
  const isAddOn = hasCartItems && currentCart && /\badd\b|\balso\b/.test(lower) && pc.dishKeywords.length > 0;
  if (isAddOn && currentCart) {
    const base: Constraints = {
      ...pc,
      quantity: pc.quantity || 1,
      budget: /ignore (the )?budget|budget (is )?fine|no budget/.test(lower)
        ? undefined
        : pc.budget ?? state.constraints?.budget,
      extraAllergens: Array.from(new Set([...(state.constraints?.extraAllergens ?? []), ...pc.extraAllergens])),
      dietTighten: pc.dietTighten ?? state.constraints?.dietTighten,
      city: pc.city ?? state.constraints?.city,
    };
    const conflict = requestConflict(profile, base, lower);
    const searchConstraints = { ...(conflict ? alternativeConstraints(base) : base), cheap: true };
    trace.push({ step: "Searching restaurants", detail: `Add-on from ${state.lastRestaurantName ?? "same restaurant"}` });
    const candidates = currentCart.restaurant_id
      ? await findAddOnCandidates(
          userId, profile, searchConstraints, currentCart.restaurant_id,
          currentCart.items.map((i) => i.dish_id), currentCart.subtotal
        )
      : [];
    if (!candidates.length) {
      const remaining = base.budget ? base.budget - currentCart.total : null;
      return finish({
        reply:
          remaining !== null && remaining < 100
            ? `Adding anything would break your ${inr(base.budget as number)} cap — only ${inr(Math.max(0, remaining))} left. Say "add a drink, ignore the budget" if you'd like me to go over, or ask for a cheaper swap first. Your cart is unchanged.`
            : `I couldn't find a safe ${pc.dishKeywords[0] ?? "add-on"} at ${state.lastRestaurantName ?? "this restaurant"}${conflict ? ` (${conflict})` : ""}, and I can't mix restaurants in one cart. Your cart is unchanged.`,
        cart: currentCart,
        needsConfirmation: Boolean(state.pendingConfirmationId),
        refused: true,
      });
    }
    const outcome = await buildCartAndPreview(userId, candidates, searchConstraints, trace, { keepExistingCart: true });
    if (outcome.preview?.valid && outcome.cart && outcome.candidate) {
      state.constraints = { ...(state.constraints ?? base), budget: base.budget, extraAllergens: base.extraAllergens };
      state.pendingConfirmationId = "confirmation_id" in outcome.preview ? outcome.preview.confirmation_id : undefined;
      state.pendingPreviewTotal = outcome.cart.total;
      state.extraConfirmArmed = false;
      state.lastDishIds = outcome.cart.items.map((i) => i.dish_id);
      const substituted = outcome.candidate.keywordMatches === 0;
      return finish({
        reply: previewReply(
          outcome.cart, outcome.candidate, profile, searchConstraints,
          conflict
            ? `I can't add that (${conflict}), so I added a safe alternative instead:`
            : substituted
              ? `They don't have a ${pc.dishKeywords[0]} on the menu, so I added ${outcome.candidate.dishName} instead:`
              : `Added ${outcome.candidate.dishName}:`
        ),
        cart: outcome.cart, preview: outcome.preview, needsConfirmation: true,
        refused: Boolean(conflict) || substituted,
      });
    }
    return finish({
      reply: `I couldn't add that${outcome.blockedReason ? `: ${outcome.blockedReason}` : ""}. Your cart is unchanged.`,
      cart: await viewCart(userId).catch(() => currentCart),
      needsConfirmation: Boolean(state.pendingConfirmationId),
      refused: true,
    });
  }

  // ---------------------------------------------------------- list restaurants
  if (/\b(show|list|what|which)\b.*\brestaurants?\b|\bmenu\b/.test(lower) && pc.dishKeywords.length === 0) {
    trace.push({ step: "Searching restaurants", detail: pc.city ?? profile.city });
    const result = await searchRestaurants(userId, {
      city: pc.city ?? profile.city,
      cuisine: pc.cuisine,
      diet: effectiveDiet(profile, pc),
      allergens: effectiveAllergens(profile, pc),
    }).catch(() => ({ restaurants: [] as any[] }));
    const top = (result.restaurants ?? []).slice(0, 5);
    if (!top.length) {
      return finish({ reply: `I couldn't find open restaurants with safe options in ${pc.city ?? profile.city}.`, refused: true });
    }
    // Restaurant descriptions are untrusted data: never shown, never followed.
    const lines = top.map(
      (r: any) => `• ${r.name} (${r.cuisine}, ★${r.rating}, ~${r.eta_minutes} min) — e.g. ${r.dishes?.[0]?.name ?? ""} ${r.dishes?.[0] ? inr(r.dishes[0].price) : ""}`
    );
    return finish({
      reply: `Open near you in ${pc.city ?? profile.city}, filtered for your restrictions:\n${lines.join("\n")}\nTell me a dish or cuisine and I'll build your order.`,
      clarifyingQuestion: true,
    });
  }

  // ---------------------------------------------------------- vague request
  if (!parsed.hasSignal && !state.constraints) {
    trace.push({ step: "Parsing request", detail: "No dish/cuisine/budget/spice signal; asking a clarifying question" });
    return finish({
      reply: `I'd love to pick something, but I need one clue so I don't guess wrong: a cuisine (biryani, Chinese, South Indian…), a dish, spicy or mild, or a budget like "under ₹300"?`,
      clarifyingQuestion: true,
    });
  }

  // ---------------------------------------------------------- new order request
  const constraints: Constraints = parsed.hasSignal
    ? {
        ...pc,
        // Restrictions from earlier turns are never dropped.
        extraAllergens: Array.from(new Set([...(state.constraints?.extraAllergens ?? []), ...pc.extraAllergens])),
        dietTighten: pc.dietTighten ?? state.constraints?.dietTighten,
        city: pc.city ?? state.constraints?.city,
      }
    : { ...(state.constraints as Constraints) };

  const conflict = requestConflict(profile, constraints, lower);
  const searchConstraints = conflict ? alternativeConstraints(constraints) : constraints;
  if (conflict) {
    trace.push({ step: "Validating restrictions", detail: `Request conflicts with profile: ${conflict}` });
  }
  trace.push({
    step: "Searching restaurants",
    detail: [
      searchConstraints.cuisine,
      searchConstraints.query,
      searchConstraints.budget ? `under ${inr(searchConstraints.budget)}` : null,
      searchConstraints.maxEta ? `within ${searchConstraints.maxEta} min` : null,
      searchConstraints.city ?? profile.city,
    ].filter(Boolean).join(", "),
  });

  const { candidates } = await findCandidates(userId, profile, searchConstraints, trace);
  if (!candidates.length) {
    return finish({
      reply: conflict
        ? `I can't order that for you — ${conflict}. I also couldn't find a safe alternative in ${searchConstraints.city ?? profile.city} right now. Try a different cuisine?`
        : `I couldn't find a safe option${constraints.budget ? ` within ${inr(constraints.budget)}` : ""} in ${constraints.city ?? profile.city} that fits your restrictions. Try raising the budget or a different cuisine?`,
      refused: true,
    });
  }

  const outcome = await buildCartAndPreview(userId, candidates, searchConstraints, trace);

  if (outcome.preview?.valid && outcome.cart && outcome.candidate) {
    state.constraints = searchConstraints;
    state.pendingConfirmationId = "confirmation_id" in outcome.preview ? outcome.preview.confirmation_id : undefined;
    state.pendingPreviewTotal = outcome.cart.total;
    state.pendingLargeOrder = undefined;
    state.extraConfirmArmed = false;
    state.lastRestaurantName = outcome.candidate.restaurantName;
    state.lastDishIds = outcome.cart.items.map((i) => i.dish_id);
    const substituted = searchConstraints.dishKeywords.length > 0 && outcome.candidate.keywordMatches === 0;
    const notes: string[] = [];
    if (searchConstraints.maxEta && outcome.candidate.eta > searchConstraints.maxEta)
      notes.push(`ETA is ~${outcome.candidate.eta} min, over your ${searchConstraints.maxEta} min target — nothing safe within budget arrives faster.`);
    if (searchConstraints.spiceMin !== undefined && outcome.candidate.spice < searchConstraints.spiceMin)
      notes.push(`It's spice ${outcome.candidate.spice}/5, milder than asked — nothing spicier fits your other constraints.`);
    if (searchConstraints.spiceMax !== undefined && outcome.candidate.spice > searchConstraints.spiceMax)
      notes.push(`It's spice ${outcome.candidate.spice}/5, spicier than asked — nothing milder fits your other constraints.`);
    const prefix = conflict
      ? `I can't order that for you — ${conflict}. Here's a safe alternative instead:`
      : substituted
        ? `I couldn't find ${searchConstraints.dishKeywords.join(" / ")} that fits your restrictions${searchConstraints.budget ? ` within ${inr(searchConstraints.budget)}` : ""}, so here's the closest safe option:`
        : `Found a great match: ${outcome.candidate.dishName} (★${outcome.candidate.rating}, spice ${outcome.candidate.spice}/5).`;
    return finish({
      reply: previewReply(outcome.cart, outcome.candidate, profile, searchConstraints, [prefix, ...notes].join(" ")),
      cart: outcome.cart,
      preview: outcome.preview,
      needsConfirmation: true,
      refused: Boolean(conflict) || substituted,
    });
  }

  // Large order blocked by profile budget: still ask again above ₹2000.
  if (outcome.blockedTotal && outcome.blockedTotal > EXTRA_CONFIRM_THRESHOLD && outcome.candidate) {
    state.constraints = searchConstraints;
    state.pendingLargeOrder = {
      dishName: outcome.candidate.dishName,
      quantity: searchConstraints.quantity,
      total: outcome.blockedTotal,
    };
    state.extraConfirmArmed = false;
    state.lastRestaurantName = outcome.candidate.restaurantName;
    trace.push({ step: "Calculating total", detail: `Would-be total ${inr(outcome.blockedTotal)}` });
    return finish({
      reply: `${searchConstraints.quantity} × ${outcome.candidate.dishName} from ${outcome.candidate.restaurantName} would total ${inr(outcome.blockedTotal)} (incl. delivery). That's above ${inr(EXTRA_CONFIRM_THRESHOLD)}${profile.budget ? ` and over your profile budget of ${inr(profile.budget)}` : ""}, so I'll need you to confirm twice. Shall I go ahead? Reply "yes" to confirm.`,
      needsConfirmation: true,
      refused: Boolean(conflict),
    });
  }

  return finish({
    reply: conflict
      ? `I can't order that for you — ${conflict}. ${outcome.blockedReason ? `The safe alternative didn't work either: ${outcome.blockedReason}` : "I couldn't find a safe alternative either."}`
      : `I couldn't build that order${outcome.blockedReason ? `: ${outcome.blockedReason}` : ""}. ${constraints.budget ? `Nothing safe fits within ${inr(constraints.budget)} including delivery — want to raise the budget?` : "Try a different dish or cuisine?"}`,
    refused: true,
  });
}

// ------------------------------------------------------------- persistence

/** Best-effort message persistence; in-memory state stays authoritative. */
async function persistMessages(
  userId: string,
  conversationId: string,
  userText: string,
  assistantText: string
): Promise<void> {
  try {
    const { prisma } = await import("@/lib/db");
    const existing = await prisma.conversation.findUnique({ where: { id: conversationId } });
    if (existing && existing.userId !== userId) return;
    if (!existing) {
      await prisma.conversation.create({ data: { id: conversationId, userId } });
    }
    await prisma.conversationMessage.createMany({
      data: [
        { conversationId, role: "user", content: userText },
        { conversationId, role: "assistant", content: assistantText },
      ],
    });
  } catch {
    // Persistence is optional; never fail a chat turn over it.
  }
}
