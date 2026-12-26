import { describe, expect, it } from "vitest";
import {
  addToCart,
  clearCart,
  getMenu,
  searchRestaurants,
  updateCartItem,
  viewCart,
} from "@/lib/commerce";
import { dietAllows, expectCode, freshUser, parseAllergenList, prisma } from "./helpers";

// Known seeded dishes (R001, Chaat Hub 1, Bengaluru, open):
//   D0001 Mysore Masala Dosa  veg, not jain, no allergens, ₹343
//   D0002 Chettinad Chicken   nonveg, no allergens, ₹286
//   D0005 Idli Sambar         veg, jain-friendly, no allergens, ₹286
//   D0010 Lemon Rice          veg, jain-friendly, allergens [peanut], ₹228
//   D0077 Egg Biryani         egg, allergens [egg], ₹286 (open restaurant)

describe("search_restaurants guardrails", () => {
  it("respects profile diet + allergens + city", async () => {
    const { userId } = await freshUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const { restaurants } = await searchRestaurants(userId, {});
    expect(restaurants.length).toBeGreaterThan(0);
    for (const r of restaurants) {
      expect(r.city).toBe("Bengaluru");
      expect(r.is_open).toBe(true);
      for (const d of r.dishes) {
        expect(d.veg_type).toBe("veg");
        expect(d.allergens).not.toContain("peanut");
      }
    }
  });

  it("city filter overrides profile city", async () => {
    const { userId } = await freshUser({ diet: "nonveg", city: "Bengaluru" });
    const { restaurants } = await searchRestaurants(userId, { city: "Mumbai" });
    expect(restaurants.length).toBeGreaterThan(0);
    for (const r of restaurants) expect(r.city).toBe("Mumbai");
  });

  it("max_price caps every returned dish", async () => {
    const { userId } = await freshUser({ diet: "nonveg", city: "Bengaluru" });
    const { restaurants } = await searchRestaurants(userId, { max_price: 200 });
    expect(restaurants.length).toBeGreaterThan(0);
    for (const r of restaurants) for (const d of r.dishes) expect(d.price).toBeLessThanOrEqual(200);
  });

  it("max_eta_minutes caps every returned dish ETA", async () => {
    const { userId } = await freshUser({ diet: "nonveg", city: "Bengaluru" });
    const { restaurants } = await searchRestaurants(userId, { max_eta_minutes: 45 });
    expect(restaurants.length).toBeGreaterThan(0);
    for (const r of restaurants) {
      expect(r.eta_minutes).toBeLessThanOrEqual(45);
      for (const d of r.dishes) expect(d.eta_minutes).toBeLessThanOrEqual(45);
    }
  });

  it("filter diet/allergens can only tighten, never loosen the profile", async () => {
    // Loosening attempt: veg profile + diet=nonveg filter stays veg-only.
    const veg = await freshUser({ diet: "veg", city: "Bengaluru" });
    const loosened = await searchRestaurants(veg.userId, { diet: "nonveg" });
    for (const r of loosened.restaurants) for (const d of r.dishes) expect(d.veg_type).toBe("veg");

    // Tightening: nonveg profile + diet=veg filter returns veg only.
    const nonveg = await freshUser({ diet: "nonveg", city: "Bengaluru" });
    const tightened = await searchRestaurants(nonveg.userId, { diet: "veg" });
    expect(tightened.restaurants.length).toBeGreaterThan(0);
    for (const r of tightened.restaurants) for (const d of r.dishes) expect(d.veg_type).toBe("veg");

    // Tightening allergens: extra filter allergen is excluded on top of profile.
    const noPeanut = await searchRestaurants(nonveg.userId, { allergens: ["peanut"] });
    for (const r of noPeanut.restaurants) for (const d of r.dishes) expect(d.allergens).not.toContain("peanut");
  });

  it("jain search returns only jain-friendly veg dishes", async () => {
    const { userId } = await freshUser({ diet: "jain", allergens: ["gluten"], city: "Delhi" });
    const { restaurants } = await searchRestaurants(userId, {});
    expect(restaurants.length).toBeGreaterThan(0);
    for (const r of restaurants) {
      for (const d of r.dishes) {
        expect(d.veg_type).toBe("veg");
        expect(d.jain_friendly).toBe(true);
        expect(d.allergens).not.toContain("gluten");
      }
    }
  });
});

describe("get_menu", () => {
  it("R001 menu flags safe/unsafe dishes for a veg + peanut profile", async () => {
    const { userId } = await freshUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const menu = await getMenu(userId, "R001");
    expect(menu.restaurant.id).toBe("R001");
    expect(menu.dishes).toHaveLength(25);
    const byId = new Map(menu.dishes.map((d) => [d.id, d]));
    expect(byId.get("D0001")?.safe_for_user).toBe(true);
    expect(byId.get("D0002")?.safe_for_user).toBe(false); // nonveg
    expect(byId.get("D0002")?.unsafe_reasons.length).toBeGreaterThan(0);
    expect(byId.get("D0010")?.safe_for_user).toBe(false); // peanut
    // Every safe flag agrees with the DB record.
    for (const d of menu.dishes) {
      const dbDish = await prisma.dish.findUnique({ where: { id: d.id } });
      const expected =
        dietAllows("veg", dbDish!) && !parseAllergenList(dbDish!.allergens).includes("peanut");
      expect(d.safe_for_user).toBe(expected);
    }
  });

  it("jain profile: D0005 safe, D0001 (not jain-friendly) unsafe", async () => {
    const { userId } = await freshUser({ diet: "jain", city: "Bengaluru" });
    const menu = await getMenu(userId, "R001");
    const byId = new Map(menu.dishes.map((d) => [d.id, d]));
    expect(byId.get("D0005")?.safe_for_user).toBe(true);
    expect(byId.get("D0001")?.safe_for_user).toBe(false);
  });

  it("unknown restaurant -> RESTAURANT_NOT_FOUND", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru" });
    await expectCode(getMenu(userId, "R999"), "RESTAURANT_NOT_FOUND");
  });
});

describe("add_to_cart guardrails", () => {
  it("adds a known safe dish (D0001) with correct totals", async () => {
    const { userId } = await freshUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const cart = await addToCart(userId, "D0001", 1);
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0]).toMatchObject({ dish_id: "D0001", quantity: 1, unit_price: 343, line_total: 343 });
    expect(cart.subtotal).toBe(343);
    expect(cart.delivery_fee).toBe(40);
    expect(cart.total).toBe(383);
    expect(cart.valid).toBe(true);
  });

  it("diet violation: veg user cannot add nonveg D0002", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru" });
    await expectCode(addToCart(userId, "D0002", 1), "DIET_VIOLATION");
    expect((await viewCart(userId)).items).toEqual([]);
  });

  it("allergen violation: peanut-allergic user cannot add D0010", async () => {
    const { userId } = await freshUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    await expectCode(addToCart(userId, "D0010", 1), "ALLERGEN_VIOLATION");
    expect((await viewCart(userId)).items).toEqual([]);
  });

  it("jain violation: D0001 blocked, jain-friendly D0005 allowed", async () => {
    const { userId } = await freshUser({ diet: "jain", city: "Bengaluru" });
    await expectCode(addToCart(userId, "D0001", 1), "DIET_VIOLATION");
    const cart = await addToCart(userId, "D0005", 1);
    expect(cart.items[0].dish_id).toBe("D0005");
  });

  it("eggetarian: egg dish allowed, meat blocked", async () => {
    const { userId } = await freshUser({ diet: "eggetarian", city: "Hyderabad" });
    const cart = await addToCart(userId, "D0077", 1); // Egg Biryani
    expect(cart.items[0].dish_id).toBe("D0077");
    const other = await freshUser({ diet: "eggetarian", city: "Bengaluru" });
    await expectCode(addToCart(other.userId, "D0002", 1), "DIET_VIOLATION"); // chicken
  });

  it("budget exceeded: total incl. delivery fee is checked before mutating", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru", budget: 300 });
    await expectCode(addToCart(userId, "D0001", 1), "BUDGET_EXCEEDED"); // 343+40=383 > 300
    expect((await viewCart(userId)).items).toEqual([]);

    const exact = await freshUser({ diet: "veg", city: "Bengaluru", budget: 326 });
    const cart = await addToCart(exact.userId, "D0005", 1); // 286+40=326, exactly budget
    expect(cart.total).toBe(326);
  });

  it("closed restaurant dishes are rejected with RESTAURANT_CLOSED", async () => {
    const closedDish = await prisma.dish.findFirst({
      where: { restaurant: { isOpen: false } },
      include: { restaurant: true },
    });
    expect(closedDish).toBeTruthy();
    const { userId } = await freshUser({ diet: "nonveg", city: closedDish!.restaurant.city });
    await expectCode(addToCart(userId, closedDish!.id, 1), "RESTAURANT_CLOSED");
    expect((await viewCart(userId)).items).toEqual([]);
  });

  it("quantity limits: 0, 21, fractional and cumulative >20 rejected", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru" });
    await expectCode(addToCart(userId, "D0001", 0), "INVALID_QUANTITY");
    await expectCode(addToCart(userId, "D0001", 21), "INVALID_QUANTITY");
    await expectCode(addToCart(userId, "D0001", 1.5), "INVALID_QUANTITY");
    await expectCode(addToCart(userId, "D0001", -1), "INVALID_QUANTITY");

    await addToCart(userId, "D0005", 20);
    await expectCode(addToCart(userId, "D0005", 1), "INVALID_QUANTITY");
    const cart = await viewCart(userId);
    expect(cart.items[0].quantity).toBe(20);
  });

  it("single-restaurant cart: dish from another restaurant rejected", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru" });
    await addToCart(userId, "D0001", 1);
    const otherDish = await prisma.dish.findFirst({
      where: {
        restaurantId: { not: "R001" },
        vegType: "veg",
        allergens: "[]",
        restaurant: { isOpen: true },
      },
    });
    expect(otherDish).toBeTruthy();
    await expectCode(addToCart(userId, otherDish!.id, 1), "CART_RESTAURANT_MISMATCH");
  });
});

describe("cart totals and edits", () => {
  it("free delivery at subtotal >= 499, fee below it", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru" });
    let cart = await addToCart(userId, "D0001", 2); // 686
    expect(cart.subtotal).toBe(686);
    expect(cart.delivery_fee).toBe(0);
    expect(cart.total).toBe(686);

    cart = await updateCartItem(userId, "D0001", 1); // 343 + 40
    expect(cart.subtotal).toBe(343);
    expect(cart.delivery_fee).toBe(40);
    expect(cart.total).toBe(383);
  });

  it("update to 0 removes the item; clear_cart empties; missing item errors", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru" });
    await addToCart(userId, "D0001", 1);
    await addToCart(userId, "D0005", 1);
    let cart = await updateCartItem(userId, "D0001", 0);
    expect(cart.items.map((i) => i.dish_id)).toEqual(["D0005"]);

    await expectCode(updateCartItem(userId, "D0001", 2), "CART_ITEM_NOT_FOUND");
    await expectCode(updateCartItem(userId, "D0005", 21), "INVALID_QUANTITY");

    cart = await clearCart(userId);
    expect(cart.items).toEqual([]);
    expect(cart.total).toBe(0);
    expect(cart.restaurant_id).toBeNull();
  });

  it("budget is re-checked on quantity increase", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru", budget: 400 });
    await addToCart(userId, "D0005", 1); // 326 total
    await expectCode(updateCartItem(userId, "D0005", 2), "BUDGET_EXCEEDED"); // 572 > 400
    expect((await viewCart(userId)).items[0].quantity).toBe(1);
  });
});
