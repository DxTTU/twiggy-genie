import { describe, expect, it } from "vitest";
import {
  createEvalUser,
  getProfile,
  loginUser,
  registerUser,
  viewCart,
} from "@/lib/commerce";
import { expectCode, freshUser } from "./helpers";

describe("auth: register + login", () => {
  it("registers, then logs in with the same credentials", async () => {
    const email = `test-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
    const registered = await registerUser(email, "correct horse battery", {
      diet: "veg",
      allergens: ["peanut"],
      city: "Pune",
    });
    expect(registered.userId).toBeTruthy();
    expect(registered.token.split(".")).toHaveLength(3); // JWT

    const loggedIn = await loginUser(email, "correct horse battery");
    expect(loggedIn.userId).toBe(registered.userId);
    expect(loggedIn.token).toBeTruthy();

    const profile = await getProfile(registered.userId);
    expect(profile.diet).toBe("veg");
    expect(profile.allergens).toContain("peanut");
    expect(profile.city).toBe("Pune");
  });

  it("rejects a wrong password and an unknown email with INVALID_CREDENTIALS", async () => {
    const email = `test-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
    await registerUser(email, "the-real-password", { diet: "nonveg", city: "Delhi" });
    await expectCode(loginUser(email, "the-wrong-password"), "INVALID_CREDENTIALS");
    await expectCode(loginUser(`nobody-${Date.now()}@example.com`, "whatever1"), "INVALID_CREDENTIALS");
  });

  it("rejects duplicate registration, short passwords and invalid diets", async () => {
    const email = `test-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
    await registerUser(email, "long-enough", { diet: "veg", city: "Mumbai" });
    await expectCode(registerUser(email, "long-enough", { diet: "veg", city: "Mumbai" }), "EMAIL_TAKEN");
    await expectCode(
      registerUser(`short-${Date.now()}@example.com`, "123", { diet: "veg", city: "Mumbai" }),
      "INVALID_PASSWORD"
    );
    await expectCode(
      registerUser(`diet-${Date.now()}@example.com`, "long-enough", { diet: "keto", city: "Mumbai" }),
      "INVALID_DIET"
    );
  });
});

describe("eval token users", () => {
  it("mints a fresh isolated user on every call", async () => {
    const a = await freshUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    const b = await freshUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru" });
    expect(a.userId).not.toBe(b.userId);
    expect(a.token).not.toBe(b.token);
    expect((await viewCart(a.userId)).items).toEqual([]);
    expect((await viewCart(b.userId)).items).toEqual([]);
  });

  it.each(["veg", "nonveg", "jain", "eggetarian"])(
    "supports diet %s with allergens, city and budget persisted",
    async (diet) => {
      const { userId, token } = await createEvalUser({
        diet,
        allergens: ["dairy", "soy"],
        city: "Chennai",
        budget: 750,
      });
      expect(token).toBeTruthy();
      const profile = await getProfile(userId);
      expect(profile.diet).toBe(diet);
      expect(profile.allergens).toEqual(expect.arrayContaining(["dairy", "soy"]));
      expect(profile.city).toBe("Chennai");
      expect(profile.budget).toBe(750);
    }
  );

  it("rejects an invalid diet for eval users", async () => {
    await expectCode(
      createEvalUser({ diet: "paleo", allergens: [], city: "Bengaluru" }),
      "INVALID_DIET"
    );
  });
});
