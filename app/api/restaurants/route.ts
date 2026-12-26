import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { searchRestaurants } from "@/lib/commerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function num(value: string | null): number | undefined {
  if (value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export async function GET(req: Request) {
  try {
    const userId = requireUser(req);
    const params = new URL(req.url).searchParams;
    const result = await searchRestaurants(userId, {
      city: params.get("city") ?? undefined,
      cuisine: params.get("cuisine") ?? undefined,
      query: params.get("query") ?? undefined,
      diet: params.get("diet") ?? undefined,
      max_price: num(params.get("max_price")),
      min_rating: num(params.get("min_rating")),
      max_eta_minutes: num(params.get("max_eta_minutes")),
      spice_level: num(params.get("spice_level")),
      allergens: params.get("allergens")?.split(",").filter(Boolean),
    });
    return NextResponse.json(result);
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    return NextResponse.json(
      { error: { code: e.code ?? "INTERNAL_ERROR", message: e.message } },
      { status: e.status ?? 500 }
    );
  }
}
