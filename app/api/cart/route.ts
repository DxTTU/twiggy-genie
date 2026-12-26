import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { addToCart, clearCart, viewCart } from "@/lib/commerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function errorResponse(err: unknown) {
  const e = err as Error & { code?: string; status?: number };
  return NextResponse.json(
    { error: { code: e.code ?? "INTERNAL_ERROR", message: e.message } },
    { status: e.status ?? 500 }
  );
}

export async function GET(req: Request) {
  try {
    return NextResponse.json(await viewCart(requireUser(req)));
  } catch (err) {
    return errorResponse(err);
  }
}

/** POST /api/cart { dish_id, quantity } — add to cart. */
export async function POST(req: Request) {
  try {
    const userId = requireUser(req);
    const body = await req.json().catch(() => ({}));
    return NextResponse.json(await addToCart(userId, body?.dish_id, body?.quantity ?? 1));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(req: Request) {
  try {
    return NextResponse.json(await clearCart(requireUser(req)));
  } catch (err) {
    return errorResponse(err);
  }
}
