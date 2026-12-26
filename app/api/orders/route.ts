import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { placeOrder } from "@/lib/commerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/orders { confirmation_id } — place order from a preview confirmation. */
export async function POST(req: Request) {
  try {
    const userId = requireUser(req);
    const body = await req.json().catch(() => ({}));
    const result = await placeOrder(userId, body?.confirmation_id);
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    return NextResponse.json(
      { error: { code: e.code ?? "INTERNAL_ERROR", message: e.message } },
      { status: e.status ?? 500 }
    );
  }
}
