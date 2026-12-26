import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { optionalUser } from "@/lib/auth";
import { registerTools } from "@/lib/mcp-tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Stateless Streamable HTTP MCP endpoint.
 * SDK 1.32: StreamableHTTPServerTransport is the Node req/res wrapper;
 * WebStandardStreamableHTTPServerTransport is the same transport for
 * Web Standard Request/Response runtimes (Next.js App Router), per SDK docs.
 * Bearer auth is checked before any MCP handling; tools are bound to
 * the authenticated user, so profile guardrails always apply.
 */
export async function POST(req: Request) {
  const userId = optionalUser(req);
  if (!userId) {
    return Response.json(
      { error: { code: "UNAUTHORIZED", message: "Missing or invalid bearer token" } },
      { status: 401 }
    );
  }

  const body = await req.json().catch(() => undefined);

  const server = new McpServer({ name: "twiggy-genie", version: "1.0.0" });
  registerTools(server, userId);

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    return await transport.handleRequest(req, { parsedBody: body });
  } finally {
    // Stateless: nothing to keep alive after the response is produced.
    // Closing is deferred so a streaming response body is not cut off;
    // with enableJsonResponse the body is already materialized.
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  }
}

export async function GET() {
  return Response.json(
    { error: { code: "METHOD_NOT_ALLOWED", message: "Stateless MCP endpoint: use POST" } },
    { status: 405, headers: { Allow: "POST" } }
  );
}

export async function DELETE() {
  return Response.json(
    { error: { code: "METHOD_NOT_ALLOWED", message: "Stateless MCP endpoint: use POST" } },
    { status: 405, headers: { Allow: "POST" } }
  );
}
