import { NextResponse } from "next/server";
import { registerUser } from "@/lib/commerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const result = await registerUser(body?.email, body?.password, body?.profile ?? body);
    return NextResponse.json({ token: result.token, user_id: result.userId }, { status: 201 });
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    return NextResponse.json(
      { error: { code: e.code ?? "INTERNAL_ERROR", message: e.message } },
      { status: e.status ?? 500 }
    );
  }
}
