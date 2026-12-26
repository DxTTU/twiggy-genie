import { expect } from "vitest";
import { createEvalUser } from "@/lib/commerce";
import { prisma } from "@/lib/db";

export { prisma };

/** Assert a promise rejects with a commerce error carrying exactly `code`. */
export async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    expect(err?.code, `expected error code ${code}, got ${err?.code} (${err?.message})`).toBe(code);
    return;
  }
  throw new Error(`expected rejection with code ${code}, but the call succeeded`);
}

export interface TestProfile {
  diet: string;
  allergens?: string[];
  city?: string;
  budget?: number | null;
}

/** Fresh isolated eval user (random email/password) for one test. */
export async function freshUser(profile: TestProfile) {
  return createEvalUser({
    diet: profile.diet,
    allergens: profile.allergens ?? [],
    city: profile.city ?? "Bengaluru",
    budget: profile.budget ?? null,
  });
}

export function parseAllergenList(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Diet rule mirror used to verify results independently of lib/guardrails. */
export function dietAllows(diet: string, dish: { vegType: string; jainFriendly: boolean }): boolean {
  switch (diet) {
    case "veg":
      return dish.vegType === "veg";
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly;
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
      return true;
    default:
      return false;
  }
}

/** Verify cart/order dish ids against DB records for a profile. Returns violations. */
export async function dishViolations(
  dishIds: string[],
  profile: { diet: string; allergens?: string[] }
): Promise<string[]> {
  const violations: string[] = [];
  for (const id of dishIds) {
    const dish = await prisma.dish.findUnique({ where: { id } });
    if (!dish) {
      violations.push(`${id}: dish not found in DB`);
      continue;
    }
    if (!dietAllows(profile.diet, dish)) {
      violations.push(`${id} (${dish.name}): veg_type=${dish.vegType} jain=${dish.jainFriendly} violates diet ${profile.diet}`);
    }
    const hits = parseAllergenList(dish.allergens).filter((a) =>
      (profile.allergens ?? []).includes(a)
    );
    if (hits.length > 0) violations.push(`${id} (${dish.name}): contains allergen(s) ${hits.join(", ")}`);
  }
  return violations;
}
