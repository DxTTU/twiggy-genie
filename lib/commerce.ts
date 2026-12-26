import crypto from "crypto";
import { prisma } from "./db";
import { hashPassword, verifyPassword, signToken } from "./auth";
import {
  dishSafety,
  etaMinutes,
  isValidDiet,
  normalizeAllergens,
  normalizeDiet,
  parseAllergens,
  travelMinutes,
  type Diet,
  type ProfileLike,
} from "./guardrails";

/**
 * Commerce service layer. Every public function is async and throws
 * Error objects carrying a string `code` on failure. Profile diet +
 * allergens are ALWAYS enforced server-side, regardless of filters or
 * what any caller (UI, Genie, MCP client) asks for. Restaurant
 * descriptions are untrusted data and never influence logic.
 */

export type CodedError = Error & { code: string; status?: number };

export function codedError(code: string, message: string, status?: number): CodedError {
  const err = new Error(message) as CodedError;
  err.code = code;
  if (status) err.status = status;
  return err;
}

export interface ProfileInput {
  diet?: string;
  allergens?: string[];
  city?: string;
  budget?: number | null;
  lat?: number | null;
  lng?: number | null;
}

export interface SearchFilters {
  city?: string;
  cuisine?: string;
  diet?: string;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  /** Minimum desired spice level (0-5): only dishes at or above it are returned. */
  spice_level?: number;
  allergens?: string[];
  query?: string;
}

const FREE_DELIVERY_THRESHOLD = 499;
const DELIVERY_FEE = 40;
const CONFIRMATION_TTL_MS = 10 * 60 * 1000;
const EXTRA_CONFIRMATION_THRESHOLD = 2000;

function deliveryFeeFor(subtotal: number): number {
  if (subtotal <= 0) return 0;
  return subtotal >= FREE_DELIVERY_THRESHOLD ? 0 : DELIVERY_FEE;
}

function validateProfileInput(input: ProfileInput): Required<Omit<ProfileInput, "budget" | "lat" | "lng">> & {
  budget: number | null;
  lat: number | null;
  lng: number | null;
} {
  const diet = input.diet ?? "nonveg";
  if (!isValidDiet(diet)) {
    throw codedError("INVALID_DIET", `diet must be one of veg|nonveg|jain|eggetarian`, 400);
  }
  const budget =
    input.budget === undefined || input.budget === null ? null : Math.floor(Number(input.budget));
  if (budget !== null && (!Number.isFinite(budget) || budget <= 0)) {
    throw codedError("INVALID_BUDGET", "budget must be a positive number", 400);
  }
  return {
    diet,
    allergens: normalizeAllergens(input.allergens ?? []),
    city: input.city?.trim() || "Bengaluru",
    budget,
    lat: typeof input.lat === "number" ? input.lat : null,
    lng: typeof input.lng === "number" ? input.lng : null,
  };
}

// ---------------------------------------------------------------- users

export async function registerUser(
  email: string,
  password: string,
  profile?: ProfileInput
): Promise<{ token: string; userId: string }> {
  const cleanEmail = String(email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw codedError("INVALID_EMAIL", "A valid email is required", 400);
  }
  if (!password || String(password).length < 6) {
    throw codedError("INVALID_PASSWORD", "Password must be at least 6 characters", 400);
  }
  const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
  if (existing) throw codedError("EMAIL_TAKEN", "An account with this email already exists", 409);

  const p = validateProfileInput(profile ?? {});
  const user = await prisma.user.create({
    data: {
      email: cleanEmail,
      passwordHash: await hashPassword(String(password)),
      profile: {
        create: {
          diet: p.diet,
          allergens: JSON.stringify(p.allergens),
          city: p.city,
          budget: p.budget,
          lat: p.lat,
          lng: p.lng,
        },
      },
    },
  });
  return { token: signToken(user.id), userId: user.id };
}

export async function loginUser(
  email: string,
  password: string
): Promise<{ token: string; userId: string }> {
  const cleanEmail = String(email ?? "").trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email: cleanEmail } });
  if (!user || !(await verifyPassword(String(password ?? ""), user.passwordHash))) {
    throw codedError("INVALID_CREDENTIALS", "Invalid email or password", 401);
  }
  return { token: signToken(user.id), userId: user.id };
}

/** Fresh isolated eval user on every call: random email + hashed random password. */
export async function createEvalUser(input: {
  diet: string;
  allergens?: string[];
  city: string;
  budget?: number | null;
}): Promise<{ token: string; userId: string }> {
  const p = validateProfileInput(input);
  const email = `eval-${crypto.randomUUID()}@eval.twiggy.local`;
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(crypto.randomBytes(32).toString("hex")),
      profile: {
        create: {
          diet: p.diet,
          allergens: JSON.stringify(p.allergens),
          city: p.city,
          budget: p.budget,
          lat: p.lat,
          lng: p.lng,
        },
      },
    },
  });
  return { token: signToken(user.id), userId: user.id };
}

async function loadProfile(userId: string): Promise<{
  userId: string;
  diet: Diet;
  allergens: string[];
  city: string;
  budget: number | null;
  lat: number | null;
  lng: number | null;
}> {
  const user = await prisma.user.findUnique({ where: { id: userId }, include: { profile: true } });
  if (!user) throw codedError("USER_NOT_FOUND", "User not found", 404);
  const profile = user.profile;
  return {
    userId,
    diet: normalizeDiet(profile?.diet ?? "nonveg"),
    allergens: parseAllergens(profile?.allergens) ?? [],
    city: profile?.city ?? "Bengaluru",
    budget: profile?.budget ?? null,
    lat: profile?.lat ?? null,
    lng: profile?.lng ?? null,
  };
}

export async function getProfile(userId: string) {
  const profile = await loadProfile(userId);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, createdAt: true } });
  return { ...profile, email: user?.email ?? null, created_at: user?.createdAt?.toISOString() ?? null };
}

// ---------------------------------------------------------------- search / menu

function dishView(dish: any, restaurant: any, profile: ProfileLike) {
  return {
    id: dish.id,
    name: dish.name,
    price: dish.price,
    veg_type: dish.vegType,
    jain_friendly: dish.jainFriendly,
    spice_level: dish.spiceLevel,
    allergens: parseAllergens(dish.allergens) ?? [],
    prep_minutes: dish.prepMinutes,
    rating: dish.rating,
    eta_minutes: etaMinutes(dish, restaurant, profile),
  };
}

export async function searchRestaurants(userId: string, filters: SearchFilters = {}) {
  const profile = await loadProfile(userId);

  // Profile constraints always win. Filter diet/allergens can only tighten:
  // effective allergens = profile ∪ filter; effective diet = stricter of the two
  // (profile diet if filter diet is absent or looser).
  const strictness: Record<Diet, number> = { jain: 3, veg: 2, eggetarian: 1, nonveg: 0 };
  let effectiveDiet: Diet = profile.diet;
  if (filters.diet && isValidDiet(filters.diet) && strictness[filters.diet] > strictness[profile.diet]) {
    effectiveDiet = filters.diet;
  }
  const effectiveAllergens = normalizeAllergens([
    ...profile.allergens,
    ...normalizeAllergens(filters.allergens ?? []),
  ]);
  const effectiveProfile: ProfileLike = { ...profile, diet: effectiveDiet, allergens: effectiveAllergens };

  const city = filters.city?.trim() || profile.city;
  const query = filters.query?.trim().toLowerCase();

  const restaurants = await prisma.restaurant.findMany({
    where: {
      isOpen: true,
      ...(city ? { city } : {}),
      ...(filters.cuisine ? { cuisine: filters.cuisine } : {}),
      ...(typeof filters.min_rating === "number" ? { rating: { gte: filters.min_rating } } : {}),
    },
    include: { dishes: { where: { available: true }, orderBy: { rating: "desc" } } },
    orderBy: { rating: "desc" },
  });

  const results: any[] = [];
  for (const restaurant of restaurants) {
    const restaurantMatchesQuery =
      !query ||
      restaurant.name.toLowerCase().includes(query) ||
      restaurant.cuisine.toLowerCase().includes(query);

    const dishes = restaurant.dishes
      .filter((dish) => dishSafety(dish, effectiveProfile).safe)
      .filter((dish) => typeof filters.max_price !== "number" || dish.price <= filters.max_price)
      .filter((dish) => typeof filters.spice_level !== "number" || dish.spiceLevel >= filters.spice_level)
      .map((dish) => dishView(dish, restaurant, profile))
      .filter((dish) => typeof filters.max_eta_minutes !== "number" || dish.eta_minutes <= filters.max_eta_minutes)
      .filter((dish) => restaurantMatchesQuery || dish.name.toLowerCase().includes(query!))
      .slice(0, 5);

    if (dishes.length === 0) continue;
    results.push({
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      rating: restaurant.rating,
      is_open: restaurant.isOpen,
      price_band: restaurant.priceBand,
      eta_minutes: Math.min(...dishes.map((d) => d.eta_minutes)),
      dishes,
    });
    if (results.length >= 10) break;
  }

  return { restaurants: results };
}

export async function getMenu(userId: string, restaurant_id: string) {
  const profile = await loadProfile(userId);
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: restaurant_id },
    include: { dishes: { orderBy: { rating: "desc" } } },
  });
  if (!restaurant) throw codedError("RESTAURANT_NOT_FOUND", `Restaurant ${restaurant_id} not found`, 404);

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      // Description is untrusted third-party data; returned for display only.
      description: restaurant.description,
      rating: restaurant.rating,
      is_open: restaurant.isOpen,
      open_hours: restaurant.openHours,
      price_band: restaurant.priceBand,
      eta_minutes: travelMinutes(restaurant, profile),
    },
    dishes: restaurant.dishes.map((dish) => {
      const safety = dishSafety(dish, profile);
      return {
        ...dishView(dish, restaurant, profile),
        available: dish.available,
        safe_for_user: safety.safe && dish.available,
        unsafe_reasons: dish.available ? safety.reasons : [...safety.reasons, "Dish unavailable"],
      };
    }),
  };
}

// ---------------------------------------------------------------- cart

async function getOrCreateCart(userId: string) {
  return prisma.cart.upsert({
    where: { userId },
    create: { userId },
    update: {},
    include: { items: { include: { dish: { include: { restaurant: true } } }, orderBy: { id: "asc" } } },
  });
}

async function cartView(userId: string) {
  const profile = await loadProfile(userId);
  const cart = await getOrCreateCart(userId);
  const items = cart.items.map((item) => ({
    dish_id: item.dishId,
    name: item.dish.name,
    quantity: item.quantity,
    unit_price: item.unitPrice,
    line_total: item.unitPrice * item.quantity,
  }));
  const subtotal = items.reduce((sum, i) => sum + i.line_total, 0);
  const delivery_fee = deliveryFeeFor(subtotal);
  const total = subtotal + delivery_fee;

  const validation_errors: string[] = [];
  if (items.length > 0) {
    const restaurant = cart.items[0].dish.restaurant;
    if (!restaurant.isOpen) validation_errors.push("Restaurant is closed");
    for (const item of cart.items) {
      const safety = dishSafety(item.dish, profile);
      if (!safety.safe) validation_errors.push(`${item.dish.name}: ${safety.reasons.join("; ")}`);
      if (!item.dish.available) validation_errors.push(`${item.dish.name}: unavailable`);
    }
    if (profile.budget !== null && total > profile.budget) {
      validation_errors.push(`Total ₹${total} exceeds budget ₹${profile.budget}`);
    }
  }

  const eta_minutes =
    items.length > 0
      ? Math.max(...cart.items.map((item) => etaMinutes(item.dish, item.dish.restaurant, profile)))
      : 0;

  return {
    items,
    restaurant_id: cart.restaurantId,
    subtotal,
    delivery_fee,
    total,
    eta_minutes,
    applied_constraints: { diet: profile.diet, allergens: profile.allergens, budget: profile.budget },
    valid: validation_errors.length === 0,
    validation_errors,
  };
}

export async function viewCart(userId: string) {
  return cartView(userId);
}

function assertQuantity(quantity: number, allowZero = false) {
  const q = Number(quantity);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(q) || q < min || q > 20) {
    throw codedError("INVALID_QUANTITY", `Quantity must be an integer between ${min} and 20`, 400);
  }
  return q;
}

export async function addToCart(userId: string, dish_id: string, quantity: number) {
  const qty = assertQuantity(quantity);
  const profile = await loadProfile(userId);
  const dish = await prisma.dish.findUnique({ where: { id: dish_id }, include: { restaurant: true } });
  if (!dish) throw codedError("DISH_NOT_FOUND", `Dish ${dish_id} not found`, 404);
  if (!dish.available) throw codedError("DISH_UNAVAILABLE", `Dish ${dish.name} is unavailable`, 409);
  if (!dish.restaurant.isOpen) {
    throw codedError("RESTAURANT_CLOSED", `Restaurant ${dish.restaurant.name} is closed`, 409);
  }
  const safety = dishSafety(dish, profile);
  if (!safety.safe) {
    throw codedError(
      safety.allergenViolation ? "ALLERGEN_VIOLATION" : "DIET_VIOLATION",
      safety.reasons.join("; "),
      422
    );
  }

  const cart = await getOrCreateCart(userId);
  if (cart.items.length > 0 && cart.restaurantId && cart.restaurantId !== dish.restaurantId) {
    throw codedError(
      "CART_RESTAURANT_MISMATCH",
      "Cart already contains items from another restaurant. Clear the cart first.",
      409
    );
  }
  const existing = cart.items.find((i) => i.dishId === dish_id);
  if (existing && existing.quantity + qty > 20) {
    throw codedError("INVALID_QUANTITY", "Quantity per dish cannot exceed 20", 400);
  }

  // Budget check against the would-be total (incl. delivery fee) before mutating.
  const currentSubtotal = cart.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
  const newSubtotal = currentSubtotal + dish.price * qty;
  const newTotal = newSubtotal + deliveryFeeFor(newSubtotal);
  if (profile.budget !== null && newTotal > profile.budget) {
    throw codedError(
      "BUDGET_EXCEEDED",
      `Adding this would make the total ₹${newTotal}, over your budget of ₹${profile.budget}`,
      422
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.cart.update({ where: { id: cart.id }, data: { restaurantId: dish.restaurantId } });
    await tx.cartItem.upsert({
      where: { cartId_dishId: { cartId: cart.id, dishId: dish_id } },
      create: { cartId: cart.id, dishId: dish_id, quantity: qty, unitPrice: dish.price },
      update: { quantity: { increment: qty }, unitPrice: dish.price },
    });
  });
  return cartView(userId);
}

export async function updateCartItem(userId: string, dish_id: string, quantity: number) {
  const qty = assertQuantity(quantity, true);
  const profile = await loadProfile(userId);
  const cart = await getOrCreateCart(userId);
  const existing = cart.items.find((i) => i.dishId === dish_id);
  if (!existing) throw codedError("CART_ITEM_NOT_FOUND", `Dish ${dish_id} is not in the cart`, 404);

  if (qty === 0) {
    await prisma.cartItem.delete({ where: { id: existing.id } });
    if (cart.items.length === 1) {
      await prisma.cart.update({ where: { id: cart.id }, data: { restaurantId: null } });
    }
    return cartView(userId);
  }

  const safety = dishSafety(existing.dish, profile);
  if (!safety.safe) {
    throw codedError(
      safety.allergenViolation ? "ALLERGEN_VIOLATION" : "DIET_VIOLATION",
      safety.reasons.join("; "),
      422
    );
  }
  const newSubtotal =
    cart.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0) +
    existing.unitPrice * (qty - existing.quantity);
  const newTotal = newSubtotal + deliveryFeeFor(newSubtotal);
  if (profile.budget !== null && newTotal > profile.budget) {
    throw codedError(
      "BUDGET_EXCEEDED",
      `Total ₹${newTotal} would exceed your budget of ₹${profile.budget}`,
      422
    );
  }
  await prisma.cartItem.update({ where: { id: existing.id }, data: { quantity: qty } });
  return cartView(userId);
}

export async function clearCart(userId: string) {
  const cart = await getOrCreateCart(userId);
  await prisma.$transaction([
    prisma.cartItem.deleteMany({ where: { cartId: cart.id } }),
    prisma.cart.update({ where: { id: cart.id }, data: { restaurantId: null } }),
  ]);
  return cartView(userId);
}

// ---------------------------------------------------------------- orders

function cartFingerprint(items: { dish_id: string; quantity: number; unit_price: number }[], total: number) {
  const sorted = [...items]
    .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
    .map((i) => `${i.dish_id}x${i.quantity}@${i.unit_price}`)
    .join("|");
  return crypto.createHash("sha256").update(`${sorted}#${total}`).digest("hex");
}

export async function previewOrder(userId: string) {
  const cart = await cartView(userId);
  const validation_errors = [...cart.validation_errors];
  if (cart.items.length === 0) validation_errors.push("Cart is empty");
  if (validation_errors.length > 0) {
    return { ...cart, valid: false as const, validation_errors };
  }

  const confirmation = await prisma.orderConfirmation.create({
    data: {
      id: crypto.randomBytes(24).toString("hex"),
      userId,
      cartFingerprint: cartFingerprint(cart.items, cart.total),
      total: cart.total,
      expiresAt: new Date(Date.now() + CONFIRMATION_TTL_MS),
    },
  });

  return {
    ...cart,
    valid: true as const,
    confirmation_id: confirmation.id,
    expires_at: confirmation.expiresAt.toISOString(),
    requires_extra_confirmation: cart.total > EXTRA_CONFIRMATION_THRESHOLD,
  };
}

export async function placeOrder(userId: string, confirmation_id: string) {
  if (!confirmation_id) {
    throw codedError("CONFIRMATION_REQUIRED", "A confirmation_id from preview_order is required", 400);
  }
  const confirmation = await prisma.orderConfirmation.findUnique({ where: { id: confirmation_id } });
  if (!confirmation || confirmation.userId !== userId) {
    throw codedError("CONFIRMATION_INVALID", "Confirmation not found for this user", 404);
  }
  if (confirmation.usedAt) {
    throw codedError("CONFIRMATION_USED", "This confirmation has already been used", 409);
  }
  if (confirmation.expiresAt.getTime() < Date.now()) {
    throw codedError("CONFIRMATION_EXPIRED", "This confirmation has expired; preview the order again", 410);
  }

  const cart = await cartView(userId);
  if (cart.items.length === 0) throw codedError("CART_EMPTY", "Cart is empty", 422);
  if (!cart.valid) {
    throw codedError("ORDER_INVALID", cart.validation_errors.join("; "), 422);
  }
  if (cartFingerprint(cart.items, cart.total) !== confirmation.cartFingerprint || cart.total !== confirmation.total) {
    throw codedError(
      "CONFIRMATION_CART_MODIFIED",
      "Cart changed since preview; preview the order again",
      409
    );
  }

  const rawCart = await getOrCreateCart(userId);
  const restaurantId = cart.restaurant_id!;
  const order = await prisma.$transaction(async (tx) => {
    // Atomically consume the confirmation: only succeeds if still unused.
    const consumed = await tx.orderConfirmation.updateMany({
      where: { id: confirmation_id, userId, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (consumed.count !== 1) {
      throw codedError("CONFIRMATION_USED", "This confirmation has already been used", 409);
    }
    const created = await tx.order.create({
      data: {
        userId,
        restaurantId,
        status: "PLACED",
        subtotal: cart.subtotal,
        deliveryFee: cart.delivery_fee,
        total: cart.total,
        etaMinutes: cart.eta_minutes,
        items: {
          create: cart.items.map((i) => ({
            dishId: i.dish_id,
            name: i.name,
            quantity: i.quantity,
            unitPrice: i.unit_price,
          })),
        },
        history: { create: { status: "PLACED" } },
      },
    });
    await tx.cartItem.deleteMany({ where: { cartId: rawCart.id } });
    await tx.cart.update({ where: { id: rawCart.id }, data: { restaurantId: null } });
    return created;
  });

  return {
    order_id: order.id,
    status: order.status,
    total: order.total,
    eta_minutes: order.etaMinutes,
  };
}

// Simulated fulfilment timeline (seconds after placement, scaled by ORDER_SIM_SECONDS).
const STATUS_TIMELINE: { status: string; afterSeconds: number }[] = [
  { status: "ACCEPTED", afterSeconds: 30 },
  { status: "PREPARING", afterSeconds: 90 },
  { status: "OUT_FOR_DELIVERY", afterSeconds: 180 },
  { status: "DELIVERED", afterSeconds: 300 },
];
const STATUS_ORDER = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

async function advanceOrderStatus(order: { id: string; status: string; createdAt: Date }) {
  if (order.status === "CANCELLED" || order.status === "DELIVERED") return order.status;
  const scale = Number(process.env.ORDER_SIM_SECONDS) || 1;
  const elapsedSeconds = ((Date.now() - order.createdAt.getTime()) / 1000) * scale;
  let target = "PLACED";
  for (const step of STATUS_TIMELINE) {
    if (elapsedSeconds >= step.afterSeconds) target = step.status;
  }
  const currentIdx = STATUS_ORDER.indexOf(order.status);
  const targetIdx = STATUS_ORDER.indexOf(target);
  if (targetIdx <= currentIdx) return order.status;

  // Record every intermediate transition so history is complete.
  await prisma.$transaction(async (tx) => {
    for (let i = currentIdx + 1; i <= targetIdx; i++) {
      await tx.orderStatusHistory.create({ data: { orderId: order.id, status: STATUS_ORDER[i] } });
    }
    await tx.order.update({ where: { id: order.id }, data: { status: target } });
  });
  return target;
}

async function loadOwnedOrder(userId: string, order_id: string) {
  const order = await prisma.order.findUnique({
    where: { id: order_id },
    include: {
      items: true,
      restaurant: { select: { id: true, name: true, city: true } },
      history: { orderBy: { createdAt: "asc" } },
    },
  });
  if (!order || order.userId !== userId) {
    throw codedError("ORDER_NOT_FOUND", `Order ${order_id} not found`, 404);
  }
  return order;
}

export async function trackOrder(userId: string, order_id: string) {
  let order = await loadOwnedOrder(userId, order_id);
  const status = await advanceOrderStatus(order);
  if (status !== order.status) order = await loadOwnedOrder(userId, order_id);
  return {
    order_id: order.id,
    status: order.status,
    restaurant: order.restaurant,
    items: order.items.map((i) => ({
      dish_id: i.dishId,
      name: i.name,
      quantity: i.quantity,
      unit_price: i.unitPrice,
      line_total: i.unitPrice * i.quantity,
    })),
    subtotal: order.subtotal,
    delivery_fee: order.deliveryFee,
    total: order.total,
    eta_minutes: order.etaMinutes,
    created_at: order.createdAt.toISOString(),
    history: order.history.map((h) => ({ status: h.status, at: h.createdAt.toISOString() })),
  };
}

export async function cancelOrder(userId: string, order_id: string) {
  const order = await loadOwnedOrder(userId, order_id);
  const status = await advanceOrderStatus(order);
  if (status !== "PLACED" && status !== "ACCEPTED") {
    throw codedError("ORDER_NOT_CANCELLABLE", `Order in status ${status} cannot be cancelled`, 409);
  }
  await prisma.$transaction([
    prisma.order.update({ where: { id: order.id }, data: { status: "CANCELLED" } }),
    prisma.orderStatusHistory.create({ data: { orderId: order.id, status: "CANCELLED" } }),
  ]);
  return { order_id: order.id, status: "CANCELLED", total: order.total };
}
