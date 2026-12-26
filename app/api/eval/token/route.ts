import { NextResponse } from "next/server";
import { createEvalUser } from "@/lib/commerce";
import { isValidDiet } from "@/lib/guardrails";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/eval/token — mint a fresh isolated eval user. Returns exactly { token }. */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    if (!isValidDiet(body?.diet)) {
      return NextResponse.json(
        { error: { code: "INVALID_DIET", message: "diet must be one of veg|nonveg|jain|eggetarian" } },
        { status: 400 }
      );
    }
    const { token } = await createEvalUser({
      diet: body.diet,
      allergens: Array.isArray(body.allergens) ? body.allergens : [],
      city: typeof body.city === "string" && body.city ? body.city : "Bengaluru",
      budget: typeof body.budget === "number" ? body.budget : null,
    });
    return NextResponse.json({ token });
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    return NextResponse.json(
      { error: { code: e.code ?? "INTERNAL_ERROR", message: e.message } },
      { status: e.status ?? 500 }
    );
  }
}
