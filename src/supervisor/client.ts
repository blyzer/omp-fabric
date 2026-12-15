import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Minimal client for an omp-supervisor hub's MCP endpoint. It mirrors the
// connection rules of the omp-supervisor plugin so a session that already
// talks to a hub reaches the same one without extra Fabric configuration:
//
//   hub URL      SUPERVISOR_URL > connection file `url` > http://127.0.0.1:$SUPERVISOR_PORT (18200)
//   hub token    SUPERVISOR_TOKEN > connection file `token` > local registry token file (local hub only)
//   MCP URL      SUPERVISOR_MCP_URL > <hub URL>/mcp
//   caller token SUPERVISOR_CALLER_TOKEN > connection file `caller_token`
//
// The bearer token is sent only when the MCP URL shares the hub URL's origin.
// Each call is one stateless JSON-RPC `tools/call` POST; the hub may answer
// with JSON or a server-sent event stream.

const DEFAULT_SUPERVISOR_PORT = 18200;

export interface SupervisorEndpoint {
  mcpUrl: string;
  headers: Record<string, string>;
}

export interface SupervisorConnectionSources {
  env: Record<string, string | undefined>;
  home: string;
  readFile(filePath: string): string | undefined;
}

const defaultSources = (): SupervisorConnectionSources => ({
  env: process.env,
  home: os.homedir(),
  readFile: (filePath) => {
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return undefined;
    }
  },
});

const trimmed = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const connectionFile = (sources: SupervisorConnectionSources): Record<string, unknown> => {
  const text = sources.readFile(path.join(sources.home, ".omp", "agent", "supervisor-connection.json"));
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
};

const sameOrigin = (left: string, right: string): boolean => {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
};

export const resolveSupervisorEndpoint = (
  sources: SupervisorConnectionSources = defaultSources(),
): SupervisorEndpoint => {
  const { env } = sources;
  const file = connectionFile(sources);
  const explicitUrl = trimmed(env.SUPERVISOR_URL) || trimmed(file.url);
  const port = Number.parseInt(trimmed(env.SUPERVISOR_PORT), 10);
  const hubUrl = (explicitUrl || `http://127.0.0.1:${Number.isFinite(port) && port > 0 ? port : DEFAULT_SUPERVISOR_PORT}`)
    .replace(/\/+$/, "");
  let token = trimmed(env.SUPERVISOR_TOKEN) || trimmed(file.token);
  if (!token && !explicitUrl) {
    const tokenFile = trimmed(env.SUPERVISOR_REGISTRY_TOKEN_FILE) ||
      path.join(sources.home, ".omp", "supervisor", "registry-token");
    token = trimmed(sources.readFile(tokenFile));
  }
  const mcpUrl = trimmed(env.SUPERVISOR_MCP_URL) || `${hubUrl}/mcp`;
  const headers: Record<string, string> = {};
  if (token && sameOrigin(mcpUrl, hubUrl)) headers.Authorization = `Bearer ${token}`;
  const callerToken = trimmed(env.SUPERVISOR_CALLER_TOKEN) || trimmed(file.caller_token);
  if (callerToken) headers["X-Supervisor-Caller-Token"] = callerToken;
  return { mcpUrl, headers };
};

/** The hub answered and refused the call (`isError`); the request was delivered. */
export class SupervisorToolError extends Error {
  readonly tool: string;
  constructor(tool: string, message: string) {
    super(message);
    this.name = "SupervisorToolError";
    this.tool = tool;
  }
}

/** The call may not have reached the hub, or its answer was lost. */
export class SupervisorTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SupervisorTransportError";
  }
}

export interface SupervisorClientOptions {
  timeoutMs: number;
  endpoint?: () => SupervisorEndpoint;
  fetch?: typeof fetch;
}

const lastSseJson = (text: string): unknown => {
  let last: unknown;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    try {
      last = JSON.parse(data);
    } catch {
      // A non-JSON data line is a keepalive or a fragment; the final frame wins.
    }
  }
  return last;
};

const resultText = (result: Record<string, unknown>): string => {
  const content = Array.isArray(result.content) ? result.content : [];
  return content
    .map((item) => (item && typeof item === "object" && (item as { type?: unknown }).type === "text"
      ? String((item as { text?: unknown }).text ?? "")
      : ""))
    .join("");
};

export class SupervisorClient {
  readonly #timeoutMs: number;
  readonly #endpoint: () => SupervisorEndpoint;
  readonly #fetch: typeof fetch;
  #nextId = 1;

  constructor(options: SupervisorClientOptions) {
    this.#timeoutMs = options.timeoutMs;
    this.#endpoint = options.endpoint ?? (() => resolveSupervisorEndpoint());
    this.#fetch = options.fetch ?? fetch;
  }

  /** Calls one Supervisor MCP tool and returns its JSON result object. */
  async call(
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const endpoint = this.#endpoint();
    if ((tool === "run" || tool === "schedule") && args.idempotency_key !== undefined) {
      // Resolve the URL and caller once. Schedule refresh also replays this RPC.
      const info = await this.#request(endpoint, "capabilities", {}, signal);
      const operations = info.operations as Record<string, Record<string, unknown>> | undefined;
      const op = operations?.[tool];
      if (info.protocolVersion !== 1 || op?.allowed !== true || op.ready !== true || op.idempotency_key !== true) {
        throw new SupervisorTransportError("Supervisor did not confirm idempotency for " + tool + "; launch withheld");
      }
    }
    return this.#request(endpoint, tool, args, signal);
  }

  async #request(
    endpoint: SupervisorEndpoint, tool: string, args: Record<string, unknown>, signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    let body: string;
    try {
      response = await this.#fetch(endpoint.mcpUrl, {
        method: "POST",
        redirect: "error",
        signal: combined,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...endpoint.headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: this.#nextId++,
          method: "tools/call",
          params: { name: tool, arguments: args },
        }),
      });
      body = await response.text();
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = timeout.aborted
        ? `timed out after ${this.#timeoutMs} ms`
        : error instanceof Error ? error.message : String(error);
      throw new SupervisorTransportError(`Supervisor ${tool} request to ${endpoint.mcpUrl} failed: ${reason}`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new SupervisorTransportError(
        `Supervisor ${tool} was refused with HTTP ${response.status}: set SUPERVISOR_TOKEN or the supervisor-connection.json token for this hub`,
      );
    }
    if (!response.ok) {
      throw new SupervisorTransportError(`Supervisor ${tool} answered HTTP ${response.status}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    let payload: unknown;
    if (contentType.includes("text/event-stream")) {
      payload = lastSseJson(body);
    } else {
      try {
        payload = JSON.parse(body);
      } catch {
        payload = undefined;
      }
    }
    if (!payload || typeof payload !== "object") {
      throw new SupervisorTransportError(`Supervisor ${tool} returned no JSON-RPC response`);
    }
    const rpc = payload as { error?: { message?: unknown }; result?: unknown };
    if (rpc.error) {
      throw new SupervisorToolError(tool, String(rpc.error.message ?? "JSON-RPC error"));
    }
    const result = rpc.result && typeof rpc.result === "object" ? rpc.result as Record<string, unknown> : {};
    const text = resultText(result);
    if (result.isError === true) throw new SupervisorToolError(tool, text || `Supervisor ${tool} failed`);
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Fall through: a plain-text result is wrapped below.
    }
    return { text };
  }
}
