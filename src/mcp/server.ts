import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { readerOf } from "../docs/access.ts";
import { sessionOf } from "./tokens.ts";
import { runTool, toolsFor, type ToolContext } from "./tools.ts";

/** Local server for the agents. It listens only on this computer, and knows who calls only by the token. */
export class BatoMcp {
  readonly #ctx: ToolContext;
  readonly #onError: (e: unknown) => void;
  readonly #http: Server;

  constructor(ctx: ToolContext, onError: (e: unknown) => void = () => {}) {
    this.#ctx = ctx;
    this.#onError = onError;
    this.#http = createServer((req, res) => {
      this.#handle(req, res).catch((e: unknown) => {
        this.#onError(e);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#http.once("error", reject);
      this.#http.listen(0, "127.0.0.1", resolve);
    });
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#http.address() as AddressInfo).port}/mcp`;
  }

  async close(): Promise<void> {
    this.#http.closeAllConnections();
    await new Promise((resolve) => this.#http.close(resolve));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A web page open in the browser must not reach this server, not even through a DNS trick.
    if (req.headers.origin || req.headers.host !== new URL(this.url).host) return void res.writeHead(403).end();
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const sessionId = token && sessionOf(this.#ctx.core, token);
    if (!sessionId) return void res.writeHead(401).end();
    if (req.method !== "POST") return void res.writeHead(405).end();

    const server = new McpServer({ name: "bato", version: "0.0.0" });
    for (const [name, tool] of toolsFor(readerOf(this.#ctx.core, sessionId).agent.role)) {
      server.registerTool(name, { description: tool.description, inputSchema: tool.input }, async (args: unknown) => {
        const { text, isError } = await runTool(this.#ctx, sessionId, name, args);
        return { content: [{ type: "text" as const, text }], isError };
      });
    }
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on("close", () => void server.close());
    await server.connect(transport as Transport);
    await transport.handleRequest(req, res);
  }
}
