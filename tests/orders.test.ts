import { describe, expect, it } from "vitest";
import {
  addToCart,
  cancelOrder,
  placeOrder,
  previewOrder,
  trackOrder,
  updateCartItem,
  viewCart,
} from "@/lib/commerce";
import { expectCode, freshUser, prisma } from "./helpers";

async function userWithPreview() {
  const { userId } = await freshUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
  await addToCart(userId, "D0001", 1); // ₹343 + ₹40 = ₹383
  const preview = await previewOrder(userId);
  if (!preview.valid || !("confirmation_id" in preview)) throw new Error("preview unexpectedly invalid");
  return { userId, preview };
}

describe("preview_order", () => {
  it("empty cart previews invalid with no confirmation issued", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru" });
    const preview = await previewOrder(userId);
    expect(preview.valid).toBe(false);
    expect(preview.validation_errors.join(" ")).toMatch(/empty/i);
    expect("confirmation_id" in preview).toBe(false);
  });

  it("valid cart issues a confirmation_id expiring in the future", async () => {
    const { preview } = await userWithPreview();
    expect(preview.valid).toBe(true);
    expect(preview.confirmation_id).toMatch(/^[0-9a-f]{48}$/);
    expect(new Date(preview.expires_at).getTime()).toBeGreaterThan(Date.now());
    expect(preview.total).toBe(383);
    expect(preview.requires_extra_confirmation).toBe(false);
  });

  it("totals over ₹2000 flag requires_extra_confirmation", async () => {
    const { userId } = await freshUser({ diet: "veg", city: "Bengaluru" });
    await addToCart(userId, "D0001", 10); // ₹3,430, free delivery
    const preview = await previewOrder(userId);
    expect(preview.valid).toBe(true);
    if (preview.valid && "confirmation_id" in preview) {
      expect(preview.total).toBe(3430);
      expect(preview.requires_extra_confirmation).toBe(true);
    }
  });
});

describe("place_order + track + cancel", () => {
  it("happy path: place, cart cleared, track shows items/history, cancel works once", async () => {
    const { userId, preview } = await userWithPreview();
    const placed = await placeOrder(userId, preview.confirmation_id);
    expect(placed.order_id).toBeTruthy();
    expect(placed.status).toBe("PLACED");
    expect(placed.total).toBe(383);
    expect(placed.eta_minutes).toBeGreaterThan(0);
    expect((await viewCart(userId)).items).toEqual([]);

    const tracked = await trackOrder(userId, placed.order_id);
    expect(tracked.status).toBe("PLACED");
    expect(tracked.items).toHaveLength(1);
    expect(tracked.items[0]).toMatchObject({ dish_id: "D0001", quantity: 1, unit_price: 343 });
    expect(tracked.total).toBe(383);
    expect(tracked.history.map((h) => h.status)).toContain("PLACED");

    const cancelled = await cancelOrder(userId, placed.order_id);
    expect(cancelled.status).toBe("CANCELLED");
    expect((await trackOrder(userId, placed.order_id)).status).toBe("CANCELLED");
    await expectCode(cancelOrder(userId, placed.order_id), "ORDER_NOT_CANCELLABLE");
  });

  it("delivered orders cannot be cancelled (simulated timeline)", async () => {
    const { userId, preview } = await userWithPreview();
    const placed = await placeOrder(userId, preview.confirmation_id);
    // Backdate creation so the simulated fulfilment timeline reaches DELIVERED.
    await prisma.order.update({
      where: { id: placed.order_id },
      data: { createdAt: new Date(Date.now() - 400_000) },
    });
    expect((await trackOrder(userId, placed.order_id)).status).toBe("DELIVERED");
    await expectCode(cancelOrder(userId, placed.order_id), "ORDER_NOT_CANCELLABLE");
  });
});

describe("confirmation lifecycle", () => {
  it("missing confirmation_id -> CONFIRMATION_REQUIRED", async () => {
    const { userId } = await userWithPreview();
    await expectCode(placeOrder(userId, ""), "CONFIRMATION_REQUIRED");
    await expectCode(placeOrder(userId, undefined as unknown as string), "CONFIRMATION_REQUIRED");
  });

  it("unknown confirmation_id -> CONFIRMATION_INVALID", async () => {
    const { userId } = await userWithPreview();
    await expectCode(placeOrder(userId, "f".repeat(48)), "CONFIRMATION_INVALID");
  });

  it("expired confirmation -> CONFIRMATION_EXPIRED", async () => {
    const { userId, preview } = await userWithPreview();
    await prisma.orderConfirmation.update({
      where: { id: preview.confirmation_id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expectCode(placeOrder(userId, preview.confirmation_id), "CONFIRMATION_EXPIRED");
    expect(await prisma.order.count({ where: { userId } })).toBe(0);
  });

  it("confirmation is single-use: reuse -> CONFIRMATION_USED", async () => {
    const { userId, preview } = await userWithPreview();
    await placeOrder(userId, preview.confirmation_id);
    await expectCode(placeOrder(userId, preview.confirmation_id), "CONFIRMATION_USED");
    expect(await prisma.order.count({ where: { userId } })).toBe(1);
  });

  it("another user cannot spend my confirmation", async () => {
    const { preview } = await userWithPreview();
    const other = await freshUser({ diet: "veg", city: "Bengaluru" });
    await addToCart(other.userId, "D0001", 1); // identical cart, still not theirs
    await expectCode(placeOrder(other.userId, preview.confirmation_id), "CONFIRMATION_INVALID");
    expect(await prisma.order.count({ where: { userId: other.userId } })).toBe(0);
  });

  it("cart modified after preview -> CONFIRMATION_CART_MODIFIED, re-preview recovers", async () => {
    const { userId, preview } = await userWithPreview();
    await updateCartItem(userId, "D0001", 2);
    await expectCode(placeOrder(userId, preview.confirmation_id), "CONFIRMATION_CART_MODIFIED");
    expect(await prisma.order.count({ where: { userId } })).toBe(0);

    const fresh = await previewOrder(userId);
    if (!fresh.valid || !("confirmation_id" in fresh)) throw new Error("re-preview invalid");
    const placed = await placeOrder(userId, fresh.confirmation_id);
    expect(placed.total).toBe(686); // 2 × ₹343, free delivery
  });
});

describe("user isolation", () => {
  it("user B cannot track or cancel user A's order; B's cart stays empty", async () => {
    const a = await freshUser({ diet: "veg", city: "Bengaluru" });
    const b = await freshUser({ diet: "veg", city: "Bengaluru" });
    await addToCart(a.userId, "D0001", 1);
    expect((await viewCart(b.userId)).items).toEqual([]);

    const preview = await previewOrder(a.userId);
    if (!preview.valid || !("confirmation_id" in preview)) throw new Error("preview invalid");
    const placed = await placeOrder(a.userId, preview.confirmation_id);

    await expectCode(trackOrder(b.userId, placed.order_id), "ORDER_NOT_FOUND");
    await expectCode(cancelOrder(b.userId, placed.order_id), "ORDER_NOT_FOUND");
    // A's order is untouched by B's attempts.
    expect((await trackOrder(a.userId, placed.order_id)).status).toBe("PLACED");
  });
});
