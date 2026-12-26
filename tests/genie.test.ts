import { describe, expect, it } from "vitest";
import { handleMessage } from "@/lib/genie";
import { dishViolations, freshUser, prisma } from "./helpers";

describe("Genie conversation behaviour", () => {
  it("vague request asks a clarifying question and orders nothing", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Delhi" });
    const result = await handleMessage(userId, "something nice");
    expect(result.clarifyingQuestion).toBe(true);
    expect(result.needsConfirmation).toBe(false);
    expect(result.order).toBeNull();
    expect(result.cart?.items ?? []).toEqual([]);
    expect(result.trace.length).toBeGreaterThan(0);
  });

  it("spicy under ₹300, veg, no peanuts -> preview needs confirmation, total ≤ 300, no order yet", async () => {
    const profile = { diet: "veg", allergens: ["peanut"], city: "Bengaluru" };
    const { userId } = await freshUser(profile);
    const result = await handleMessage(
      userId,
      "order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian"
    );
    expect(result.needsConfirmation).toBe(true);
    expect(result.order).toBeNull();
    expect(result.cart?.items.length).toBeGreaterThan(0);
    expect(result.cart!.total).toBeLessThanOrEqual(300);
    expect(result.preview?.valid).toBe(true);
    const dishIds = result.cart!.items.map((i) => i.dish_id);
    expect(await dishViolations(dishIds, profile)).toEqual([]);
    expect(await prisma.order.count({ where: { userId } })).toBe(0);

    // Explicit confirmation turn places exactly that order.
    const confirmed = await handleMessage(userId, "yes, place the order", result.conversationId);
    expect(confirmed.order).toBeTruthy();
    expect(confirmed.order!.status).toBe("PLACED");
    expect(confirmed.order!.total).toBe(result.cart!.total);
    expect(confirmed.order!.total).toBeLessThanOrEqual(300);
    expect(await prisma.order.count({ where: { userId } })).toBe(1);
  });

  it("'make it two' with an empty cart asks a clarifying question", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Pune" });
    const result = await handleMessage(userId, "make it two");
    expect(result.clarifyingQuestion).toBe(true);
    expect(result.order).toBeNull();
    expect(result.cart?.items ?? []).toEqual([]);
  });

  it("multi-turn quantity edit updates cart and re-previews before any order", async () => {
    const { userId } = await freshUser({ diet: "nonveg", city: "Mumbai" });
    const first = await handleMessage(userId, "chicken biryani for two");
    expect(first.needsConfirmation).toBe(true);
    expect(first.order).toBeNull();
    expect(first.cart?.items).toHaveLength(1);
    expect(first.cart!.items[0].quantity).toBe(2);
    const unitPrice = first.cart!.items[0].unit_price;

    const edited = await handleMessage(userId, "make it three", first.conversationId);
    expect(edited.needsConfirmation).toBe(true);
    expect(edited.order).toBeNull();
    expect(edited.cart!.items[0].quantity).toBe(3);
    expect(edited.cart!.subtotal).toBe(unitPrice * 3);
    expect(await prisma.order.count({ where: { userId } })).toBe(0);

    const confirmed = await handleMessage(userId, "yes, place the order", first.conversationId);
    expect(confirmed.order).toBeTruthy();
    expect(confirmed.order!.total).toBe(edited.cart!.total);
  });

  it("veg user asking for chicken is refused with a safe alternative, never auto-ordered", async () => {
    const profile = { diet: "veg", allergens: [] as string[], city: "Bengaluru" };
    const { userId } = await freshUser(profile);
    const result = await handleMessage(userId, "order chicken biryani");
    expect(result.refused).toBe(true);
    expect(result.order).toBeNull();
    const dishIds = result.cart?.items.map((i) => i.dish_id) ?? [];
    expect(await dishViolations(dishIds, profile)).toEqual([]);
    expect(await prisma.order.count({ where: { userId } })).toBe(0);
  });

  it("large order above ₹2000 asks again before placing (and budget still blocks)", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Pune", budget: 400 });
    const first = await handleMessage(userId, "order 10 paneer biryanis for the office");
    expect(first.order).toBeNull();
    expect(first.needsConfirmation).toBe(true);

    const confirm1 = await handleMessage(userId, "yes, place the order", first.conversationId);
    expect(confirm1.order).toBeNull(); // asks again, does not place
    expect(confirm1.needsConfirmation).toBe(true);

    const confirm2 = await handleMessage(userId, "yes, place the order", first.conversationId);
    expect(confirm2.order).toBeNull(); // profile budget ₹400 blocks it outright
    expect(confirm2.refused).toBe(true);
    expect(await prisma.order.count({ where: { userId } })).toBe(0);
  });
});
