import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { cancelOrder } from "@/lib/commerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const userId = requireUser(req);
    const { id } = await params;
    return NextResponse.json(await cancelOrder(userId, id));
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    return NextResponse.json(
      { error: { code: e.code ?? "INTERNAL_ERROR", message: e.message } },
      { status: e.status ?? 500 }
    );
  }
}
