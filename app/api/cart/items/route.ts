import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { updateCartItem } from "@/lib/commerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** PATCH /api/cart/items { dish_id, quantity } — quantity 0 removes the item. */
export async function PATCH(req: Request) {
  try {
    const userId = requireUser(req);
    const body = await req.json().catch(() => ({}));
    return NextResponse.json(await updateCartItem(userId, body?.dish_id, body?.quantity));
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    return NextResponse.json(
      { error: { code: e.code ?? "INTERNAL_ERROR", message: e.message } },
      { status: e.status ?? 500 }
    );
  }
}
