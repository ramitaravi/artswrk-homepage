/**
 * ARTSWRK DATA CONNECTOR
 * ─────────────────────────────────────────────────────────────────────────────
 * Lets Claude (claude.ai, the Claude apps) read Artswrk production data and make
 * small, approved changes. Added in claude.ai Settings > Connectors with the URL
 * https://<site>/mcp. The database password never leaves this server.
 *
 * OFF unless CONNECTOR_ENABLED=true. Only admins whose email is in
 * CONNECTOR_ALLOWED_EMAILS can connect. See docs/artswrk-data-connector.md.
 */
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { baseUrl, registerConnectorOAuth, userForAccessToken } from "./oauth";
import { buildConnectorServer } from "./tools";
import { registerApprovalPage } from "./approve";

async function requireBearer(req: Request, res: Response, next: NextFunction) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
  const user = m ? await userForAccessToken(m[1].trim()).catch(() => null) : null;
  if (!user) {
    res.set("WWW-Authenticate", `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource"`);
    return res.status(401).json({ error: "unauthorized" });
  }
  (req as any).connectorUser = user;
  next();
}

export function registerArtswrkConnector(app: Express) {
  if (process.env.CONNECTOR_ENABLED !== "true") return;
  registerConnectorOAuth(app);
  registerApprovalPage(app);

  app.post("/mcp", express.json({ limit: "1mb" }), requireBearer, async (req, res) => {
    const user = (req as any).connectorUser as { id: number; email: string };
    // Stateless: a fresh server and transport per request.
    const server = buildConnectorServer({ userId: user.id, email: user.email, baseUrl: baseUrl(req) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e: any) {
      console.error("[Connector] MCP error:", e?.message ?? e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  app.get("/mcp", (_req, res) => res.status(405).set("Allow", "POST").end());
  app.delete("/mcp", (_req, res) => res.status(405).set("Allow", "POST").end());
  console.log("[Connector] Artswrk Data connector enabled at /mcp");
}
