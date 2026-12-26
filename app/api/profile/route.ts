import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { getProfile } from "@/lib/commerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const userId = requireUser(req);
    return NextResponse.json(await getProfile(userId));
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    return NextResponse.json(
      { error: { code: e.code ?? "INTERNAL_ERROR", message: e.message } },
      { status: e.status ?? 500 }
    );
  }
}
