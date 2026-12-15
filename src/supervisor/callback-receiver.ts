import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { SupervisorSteps } from "./steps.js";

// HTTP receiver for omp-supervisor completion callbacks. It runs inside a
// Fabric resident host, so finished steps settle in the mesh ledger without
// anyone polling the hub.
//
// The hub posts `job.terminal` JSON with `Authorization: Bearer <key>` to the
// URL registered for the callback id in its SUPERVISOR_CALLBACK_WEBHOOKS. The
// receiver listens on loopback only, checks the key in constant time, and
// answers 2xx once the ledger is written, so the hub's own retries cover a
// failed write. Delivery is at least once; settling is idempotent.

export const SUPERVISOR_CALLBACK_PATH = "/fabric/supervisor/callback";
const MAX_BODY_BYTES = 1024 * 1024;
const OPEN_STEPS_CACHE_MS = 1_000;
const DEFAULT_REBIND_MS = 10_000;
const TERMINAL = new Set(["done", "error", "canceled"]);

/** Where the callback key lives: OMP_FABRIC_SUPERVISOR_CALLBACK_KEY_FILE, else ~/.omp/fabric. */
export const defaultCallbackKeyPath = (): string =>
  process.env.OMP_FABRIC_SUPERVISOR_CALLBACK_KEY_FILE?.trim() ||
  path.join(os.homedir(), ".omp", "fabric", "supervisor-callback.key");

/** Reads the shared callback key, creating a random one (mode 0600) on first use. */
export const loadOrCreateCallbackKey = (keyPath: string): string => {
  const existing = readKey(keyPath);
  if (existing) return existing;
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  const key = randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(keyPath, `${key}\n`, { flag: "wx", mode: 0o600 });
    return key;
  } catch (error) {
    // Another process created it first; use theirs.
    const raced = readKey(keyPath);
    if (raced) return raced;
    throw error;
  }
};

const readKey = (keyPath: string): string | undefined => {
  try {
    const key = fs.readFileSync(keyPath, "utf8").trim();
    return key.length >= 32 ? key : undefined;
  } catch {
    return undefined;
  }
};

export interface SupervisorCallbackReceiverOptions {
  steps: SupervisorSteps;
  port: number;
  key: string;
  host?: string;
  rebindMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

const bearerMatches = (header: string | undefined, key: string): boolean => {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!match) return false;
  const given = Buffer.from(match[1]!.trim());
  const expected = Buffer.from(key);
  return given.length === expected.length && timingSafeEqual(given, expected);
};

const send = (response: http.ServerResponse, status: number, body: Record<string, unknown>): void => {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
};

export class SupervisorCallbackReceiver {
  readonly #options: SupervisorCallbackReceiverOptions;
  readonly #now: () => number;
  #server: http.Server | undefined;
  #binding: Promise<boolean> | undefined;
  #lastBindAttempt = -Infinity;
  #openCache: { at: number; open: boolean } | undefined;
  #closed = false;

  constructor(options: SupervisorCallbackReceiverOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  get bound(): boolean {
    return this.#server?.listening === true;
  }

  /** Bound address, for tests that listen on port 0. */
  address(): AddressInfo | undefined {
    const address = this.#server?.address();
    return address && typeof address === "object" ? address : undefined;
  }

  /**
   * Binds the port. Returns false when another resident host of this project
   * already holds it; that host receives the callbacks. After a bind, launched
   * steps are refreshed once to catch callbacks sent while nobody listened.
   */
  start(): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    if (this.bound) return Promise.resolve(true);
    this.#binding ??= this.#bind().finally(() => {
      this.#binding = undefined;
    });
    return this.#binding;
  }

  /**
   * Whether the host must stay up: this receiver holds the port and a launched
   * step still waits for its callback. A receiver that lost the port to
   * another host retries the bind here, throttled.
   */
  keepAlive(): boolean {
    const now = this.#now();
    if (!this.#openCache || now - this.#openCache.at >= OPEN_STEPS_CACHE_MS) {
      let open = false;
      try {
        open = this.#options.steps.hasOpenCallbackSteps();
      } catch {
        open = false;
      }
      this.#openCache = { at: now, open };
    }
    const { open } = this.#openCache;
    if (open && !this.bound && now - this.#lastBindAttempt >= (this.#options.rebindMs ?? DEFAULT_REBIND_MS)) {
      void this.start();
    }
    return open && this.bound;
  }

  async close(): Promise<void> {
    this.#closed = true;
    const server = this.#server;
    this.#server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async #bind(): Promise<boolean> {
    this.#lastBindAttempt = this.#now();
    const server = http.createServer((request, response) => {
      void this.#handle(request, response).catch((error: unknown) => {
        this.#log(`callback handling failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!response.headersSent) send(response, 500, { error: "internal error" });
      });
    });
    server.requestTimeout = 30_000;
    const bound = await new Promise<boolean>((resolve) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.close();
        if (error.code !== "EADDRINUSE") this.#log(`callback receiver cannot listen: ${error.message}`);
        resolve(false);
      };
      server.once("error", onError);
      server.listen(this.#options.port, this.#options.host ?? "127.0.0.1", () => {
        server.off("error", onError);
        resolve(true);
      });
    });
    if (!bound) return false;
    if (this.#closed) {
      server.close();
      return false;
    }
    this.#server = server;
    this.#openCache = undefined;
    void this.#options.steps.reconcileOpen().catch(() => undefined);
    return true;
  }

  async #handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (request.url !== SUPERVISOR_CALLBACK_PATH) {
      send(response, 404, { error: "not found" });
      return;
    }
    if (request.method !== "POST") {
      send(response, 405, { error: "POST only" });
      return;
    }
    if (!bearerMatches(request.headers.authorization, this.#options.key)) {
      send(response, 401, { error: "bad credentials" });
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) {
        send(response, 413, { error: "body too large" });
        request.destroy();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      payload = parsed as Record<string, unknown>;
    } catch {
      send(response, 400, { error: "invalid JSON" });
      return;
    }
    const jobId = typeof payload.id === "string" ? payload.id : "";
    const status = typeof payload.status === "string" ? payload.status : "";
    if (payload.event !== "job.terminal" || !jobId || !TERMINAL.has(status)) {
      // Not a completion this receiver understands; acknowledge so the hub stops retrying.
      send(response, 202, { ignored: true });
      return;
    }
    let settled: string[];
    try {
      settled = await this.#options.steps.settleFromCallback(jobId, status, undefined, payload.termination_reason);
    } catch (error) {
      // A failed ledger write: let the hub retry the delivery.
      this.#log(`callback for ${jobId} not recorded: ${error instanceof Error ? error.message : String(error)}`);
      send(response, 503, { error: "ledger unavailable" });
      return;
    }
    this.#openCache = undefined;
    send(response, 200, { jobId, settled });
  }

  #log(message: string): void {
    this.#options.log?.(`supervisor callback: ${message}`);
  }
}
