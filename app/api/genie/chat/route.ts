import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { handleMessage } from "@/lib/genie";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/genie/chat { text | message, conversation_id? }
 * Delegates to lib/genie.ts handleMessage(userId, text, conversationId?),
 * owned by the Genie agent.
 */
export async function POST(req: Request) {
  try {
    const userId = requireUser(req);
    const body = await req.json().catch(() => ({}));
    const text = typeof body?.text === "string" ? body.text : body?.message;
    if (typeof text !== "string" || !text.trim()) {
      return NextResponse.json(
        { error: { code: "INVALID_MESSAGE", message: "text is required" } },
        { status: 400 }
      );
    }
    const result = await handleMessage(userId, text, body?.conversation_id ?? body?.conversationId);
    return NextResponse.json(result);
  } catch (err) {
    const e = err as Error & { code?: string; status?: number };
    return NextResponse.json(
      { error: { code: e.code ?? "INTERNAL_ERROR", message: e.message } },
      { status: e.status ?? 500 }
    );
  }
}
