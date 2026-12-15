import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeFabricConfig } from "../src/config.js";
import { MeshStore, type MeshIdentity } from "../src/mesh/store.js";
import type { FabricInvocationContext } from "../src/protocol.js";
import { SupervisorProvider } from "../src/providers/supervisor-provider.js";
import {
  resolveSupervisorEndpoint,
  SupervisorClient,
  SupervisorToolError,
  SupervisorTransportError,
} from "../src/supervisor/client.js";
import { SUPERVISOR_STEP_TOPIC, SupervisorSteps } from "../src/supervisor/steps.js";
import {
  loadOrCreateCallbackKey,
  SUPERVISOR_CALLBACK_PATH,
  SupervisorCallbackReceiver,
} from "../src/supervisor/callback-receiver.js";

const roots: string[] = [];
const identity: MeshIdentity = { id: "session:test", name: "main", kind: "main", sessionId: "test" };

const createStore = (): MeshStore => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fabric-supervisor-"));
  roots.push(root);
  return new MeshStore(root, 64 * 1024, 100);
};

const context: FabricInvocationContext = {
  cwd: process.cwd(),
  signal: undefined,
  parentToolCallId: "test",
  nestedToolCallId: "nested",
  extensionContext: {} as ExtensionContext,
  update() {},
};

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

type ToolArgs = Record<string, unknown>;

// An in-memory hub with omp-supervisor's idempotency semantics for run and
// schedule: same key + same arguments replays, different arguments refuse.
class FakeHub {
  readonly calls: { tool: string; args: ToolArgs }[] = [];
  readonly jobs = new Map<string, { status: string; report: string }>();
  readonly schedules = new Map<string, { target: string; status: string; child?: string }>();
  readonly keys = new Map<string, { fingerprint: string; id: string }>();
  capabilities: unknown = {
    protocolVersion: 1,
    operations: {
      run: { allowed: true, ready: true, idempotency_key: true },
      schedule: { allowed: true, ready: true, idempotency_key: true },
    },
  };
  beforeResponse?: (tool: string) => Promise<void>;
  launches = 0;
  loseNextAnswer = false;
  refuseNext: string | undefined;
  #next = 1;

  readonly fetch: typeof fetch = async (_url, init) => {
    const rpc = JSON.parse(String(init?.body)) as { id: number; params: { name: string; arguments: ToolArgs } };
    const { name, arguments: args } = rpc.params;
    this.calls.push({ tool: name, args });
    let text: string;
    let isError = false;
    try {
      text = JSON.stringify(name === "capabilities" ? this.capabilities : this.#handle(name, args));
    } catch (error) {
      isError = true;
      text = error instanceof Error ? error.message : String(error);
    }
    if (this.loseNextAnswer && name !== "capabilities") {
      this.loseNextAnswer = false;
      throw new TypeError("socket hang up");
    }
    await this.beforeResponse?.(name);
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text }], isError } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  finish(jobId: string, status = "done", report = "all green"): void {
    this.jobs.set(jobId, { status, report });
    for (const [id, schedule] of this.schedules) {
      if (schedule.target === jobId && schedule.status === "pending") {
        const child = this.#launch();
        this.schedules.set(id, { ...schedule, status: "started", child });
      }
    }
  }

  #launch(): string {
    this.launches++;
    const id = `sub_${this.#next++}`;
    this.jobs.set(id, { status: "running", report: "" });
    return id;
  }

  #idempotent(tool: string, args: ToolArgs, create: () => string): { id: string; replay: boolean } {
    const key = typeof args.idempotency_key === "string" ? args.idempotency_key : "";
    const { parent_session_id: _p, root_session_id: _r, ...compared } = args;
    const fingerprint = JSON.stringify(compared);
    const slot = `${tool}:${key}`;
    const existing = key ? this.keys.get(slot) : undefined;
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error(`idempotency_key "${key}" was already used for ${tool} with different arguments`);
      return { id: existing.id, replay: true };
    }
    const id = create();
    if (key) this.keys.set(slot, { fingerprint, id });
    return { id, replay: false };
  }

  #handle(tool: string, args: ToolArgs): Record<string, unknown> {
    if (this.refuseNext) {
      const message = this.refuseNext;
      this.refuseNext = undefined;
      throw new Error(message);
    }
    switch (tool) {
      case "prompt":
        return args.mode === "aside"
          ? { request_id: "g1", status: "answered", result: "external answer" }
          : { delivery_id: "d1", status: "delivered" };
      case "agent": return { request: { id: "d1", status: "acked", result: "answer" } };
      case "run": {
        const { id, replay } = this.#idempotent("run", args, () => this.#launch());
        return { job_id: id, status: this.jobs.get(id)!.status, idempotent_replay: replay };
      }
      case "schedule": {
        const target = String(args.job_id);
        if (!this.jobs.has(target)) throw new Error(`job "${target}" not found`);
        const { id, replay } = this.#idempotent("schedule", args, () => {
          const scheduleId = `sch_${this.#next++}`;
          this.schedules.set(scheduleId, { target, status: "pending" });
          return scheduleId;
        });
        const schedule = this.schedules.get(id)!;
        return {
          schedule_id: id,
          status: schedule.status,
          idempotent_replay: replay,
          ...(schedule.child ? { child_job_id: schedule.child } : {}),
        };
      }
      case "status": {
        const job = this.jobs.get(String(args.job_id));
        if (!job) throw new Error("job not found");
        return { job_id: args.job_id, ...job };
      }
      case "result": {
        const job = this.jobs.get(String(args.job_id));
        if (!job) throw new Error("job not found");
        return { job_id: args.job_id, status: job.status, report: job.report };
      }
      case "cancel": {
        if (typeof args.schedule_id === "string") {
          const schedule = this.schedules.get(args.schedule_id)!;
          this.schedules.set(args.schedule_id, { ...schedule, status: "canceled" });
          return { schedule_id: args.schedule_id, canceled: true };
        }
        const jobId = String(args.job_id);
        this.jobs.set(jobId, { status: "canceled", report: "" });
        return { job_id: jobId, status: "canceled", canceled: true };
      }
      default:
        throw new Error(`unknown tool ${tool}`);
    }
  }
}

const endpoint = () => ({ mcpUrl: "http://hub.test/mcp", headers: {} });

const setup = (options: { callbackTarget?: string; store?: MeshStore } = {}) => {
  const hub = new FakeHub();
  const store = options.store ?? createStore();
  const steps = new SupervisorSteps({
    client: new SupervisorClient({ timeoutMs: 5_000, endpoint, fetch: hub.fetch }),
    store,
    identity,
    ...(options.callbackTarget ? { callbackTarget: options.callbackTarget } : {}),
  });
  return { hub, store, steps, provider: new SupervisorProvider(steps) };
};

describe("supervisor endpoint resolution", () => {
  // Paths are built with path.join so the fixtures match on Windows too.
  const home = path.join(path.sep, "home", "u");
  const connectionFile = path.join(home, ".omp", "agent", "supervisor-connection.json");
  const registryTokenFile = path.join(home, ".omp", "supervisor", "registry-token");
  const sources = (env: Record<string, string>, files: Record<string, string> = {}) => ({
    env,
    home,
    readFile: (filePath: string) => files[filePath],
  });

  it("uses the local hub and its registry token when nothing is configured", () => {
    const resolved = resolveSupervisorEndpoint(sources({}, { [registryTokenFile]: "local-token\n" }));
    expect(resolved).toEqual({
      mcpUrl: "http://127.0.0.1:18200/mcp",
      headers: { Authorization: "Bearer local-token" },
    });
  });

  it("prefers environment over the connection file and never reads the local token for a remote hub", () => {
    const resolved = resolveSupervisorEndpoint(sources(
      { SUPERVISOR_URL: "https://hub.example/", SUPERVISOR_CALLER_TOKEN: "caller" },
      {
        [connectionFile]: JSON.stringify({ url: "https://other.example", token: "file-token" }),
        [registryTokenFile]: "local-token",
      },
    ));
    expect(resolved).toEqual({
      mcpUrl: "https://hub.example/mcp",
      headers: { Authorization: "Bearer file-token", "X-Supervisor-Caller-Token": "caller" },
    });
  });

  it("withholds the bearer token from an MCP URL on another origin", () => {
    const resolved = resolveSupervisorEndpoint(sources({
      SUPERVISOR_URL: "https://hub.example",
      SUPERVISOR_TOKEN: "t",
      SUPERVISOR_MCP_URL: "https://elsewhere.example/mcp",
    }));
    expect(resolved.headers).toEqual({});
  });
});

describe("supervisor client", () => {
  const respond = (body: string, contentType: string, status = 200): typeof fetch =>
    async () => new Response(body, { status, headers: { "content-type": contentType } });

  it("reads JSON and server-sent event answers", async () => {
    const result = { content: [{ type: "text", text: '{"job_id":"sub_1"}' }] };
    const json = new SupervisorClient({ timeoutMs: 1_000, endpoint, fetch: respond(JSON.stringify({ result }), "application/json") });
    expect(await json.call("run", {})).toEqual({ job_id: "sub_1" });
    const sse = new SupervisorClient({
      timeoutMs: 1_000,
      endpoint,
      fetch: respond(`event: message\ndata: ${JSON.stringify({ result })}\n\n`, "text/event-stream"),
    });
    expect(await sse.call("run", {})).toEqual({ job_id: "sub_1" });
  });

  it("separates hub refusals from transport failures", async () => {
    const refused = new SupervisorClient({
      timeoutMs: 1_000,
      endpoint,
      fetch: respond(JSON.stringify({ result: { isError: true, content: [{ type: "text", text: "nope" }] } }), "application/json"),
    });
    await expect(refused.call("run", {})).rejects.toBeInstanceOf(SupervisorToolError);
    const unauthorized = new SupervisorClient({ timeoutMs: 1_000, endpoint, fetch: respond("", "text/plain", 401) });
    await expect(unauthorized.call("run", {})).rejects.toBeInstanceOf(SupervisorTransportError);
    const down = new SupervisorClient({
      timeoutMs: 1_000,
      endpoint,
      fetch: async () => { throw new TypeError("connect ECONNREFUSED"); },
    });
    await expect(down.call("run", {})).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("supervisor steps", () => {
  it("records a run step and returns it again without relaunching", async () => {
    const { hub, store, steps } = setup();
    const step = await steps.start({ stepId: "build", prompt: "run the build", machine: "mac" });
    expect(step).toMatchObject({ state: "launched", kind: "run", jobId: "sub_1", attempts: 1 });
    expect(hub.calls[1]!.args).toMatchObject({
      machine: "mac",
      idempotency_key: steps.idempotencyKey("build"),
      root_session_id: "test",
    });
    expect(await steps.start({ stepId: "build", prompt: "run the build", machine: "mac" })).toEqual(step);
    expect(hub.calls.map(c => c.tool)).toEqual(["capabilities", "run"]);
    const events = await store.read({ topic: SUPERVISOR_STEP_TOPIC });
    expect(events.map((event) => event.kind)).toEqual(["step.pending", "step.launched"]);
  });

  it("recovers a lost answer by resending the same key, launching once", async () => {
    const { hub, steps } = setup();
    hub.loseNextAnswer = true;
    await expect(steps.start({ stepId: "deploy", prompt: "deploy" })).rejects.toBeInstanceOf(SupervisorTransportError);
    expect(steps.get("deploy")).toMatchObject({ state: "pending" });
    const step = await steps.start({ stepId: "deploy", prompt: "deploy" });
    expect(step).toMatchObject({ state: "launched", jobId: "sub_1" });
    expect(hub.launches).toBe(1);
  });

  it("refuses a different request under an existing step id", async () => {
    const { steps } = setup();
    await steps.start({ stepId: "lint", prompt: "lint" });
    await expect(steps.start({ stepId: "lint", prompt: "lint everything" })).rejects.toThrow(/different request/);
  });

  it("marks refused launches failed and retries them, but never retries an indeterminate key", async () => {
    const { hub, steps } = setup();
    hub.refuseNext = "machine \"nope\" is not configured";
    await expect(steps.start({ stepId: "a", prompt: "p" })).rejects.toBeInstanceOf(SupervisorToolError);
    expect(steps.get("a")).toMatchObject({ state: "failed", error: 'machine "nope" is not configured' });
    expect(await steps.start({ stepId: "a", prompt: "p" })).toMatchObject({ state: "launched" });

    hub.refuseNext = 'the run call with idempotency_key "k" was interrupted by a Supervisor restart before its job was recorded';
    await expect(steps.start({ stepId: "b", prompt: "p" })).rejects.toBeInstanceOf(SupervisorToolError);
    expect(steps.get("b")).toMatchObject({ state: "indeterminate" });
    const callsBefore = hub.calls.length;
    await expect(steps.start({ stepId: "b", prompt: "p" })).rejects.toThrow(/indeterminate/);
    expect(hub.calls).toHaveLength(callsBefore);
  });

  it("observes a quota wait and resumption without relaunching or storing provider diagnostics", async () => {
    const { hub, steps } = setup();
    await steps.start({ stepId: "retry", prompt: "test", steerable: true });
    const job = hub.jobs.get("sub_1")!;
    expect(hub.calls.find(c => c.tool === "run")?.args.steerable).toBe(true);
    const timing = { attempt: 1, maxAttempts: 2, delayMs: 60000, startedAtMs: 1000, recoveryAttempt: 1, quotaResetAtMs: 61000 };
    Object.assign(job, { retry_state: { ...timing, errorMessage: "private detail" }, deadline: "2027-01-01T00:00:00Z" });
    const waiting = await steps.refresh("retry");
    expect(waiting.retry).toEqual(timing);
    expect(waiting.state).toBe("launched");
    expect(waiting.deadline).toBe("2027-01-01T00:00:00Z");
    Object.assign(job, { retry_state: null, quota_recoveries: 1 });
    const resumed = await steps.refresh("retry");
    expect(resumed.retry).toBeUndefined();
    expect(resumed).toMatchObject({ jobId: "sub_1", quotaRecoveries: 1, state: "launched" });
    Object.assign(job, { status: "error", termination_reason: "provider_policy" });
    expect(await steps.refresh("retry")).toMatchObject({ state: "settled", terminationReason: "provider_policy" });
    await steps.start({ stepId: "retry", prompt: "test", steerable: true });
    expect(hub.calls.filter(c => c.tool === "run")).toHaveLength(1);
  });

  it("settles a run step from status and reads its result", async () => {
    const { hub, steps } = setup();
    await steps.start({ stepId: "test", prompt: "run tests" });
    expect(await steps.refresh("test")).toMatchObject({ state: "launched", jobStatus: "running" });
    hub.finish("sub_1", "done", "42 passed");
    const { step, result } = await steps.result("test", 2_000);
    expect(step).toMatchObject({ state: "settled", jobStatus: "done" });
    expect(step.settledAt).toBeTypeOf("number");
    expect(result).toMatchObject({ report: "42 passed" });
  });

  it("chains a step after another through a Supervisor schedule", async () => {
    const { hub, steps } = setup({ callbackTarget: "fabric-steps" });
    await steps.start({ stepId: "build", prompt: "build" });
    await expect(steps.start({ stepId: "ship", prompt: "ship", after: "build", machine: "x" })).rejects.toThrow(/inherits machine/);
    const ship = await steps.start({ stepId: "ship", prompt: "ship", after: "build" });
    expect(ship).toMatchObject({ kind: "schedule", state: "launched", scheduleId: "sch_2", after: "build" });
    expect(ship.jobId).toBeUndefined();
    expect(hub.calls.at(-1)!.args).toMatchObject({ job_id: "sub_1", notify_on_completion: true, parent_agent_id: "fabric-steps" });

    hub.finish("sub_1");
    const fired = await steps.refresh("ship");
    expect(fired).toMatchObject({ jobId: "sub_3", jobStatus: "running", state: "launched" });
    expect(hub.launches).toBe(2);
  });

  it("refuses after for a step that has no job yet", async () => {
    const { steps } = setup();
    await expect(steps.start({ stepId: "later", prompt: "p", after: "missing" })).rejects.toThrow(/no Supervisor job yet/);
  });

  it("cancels a pending schedule and a running job", async () => {
    const { hub, steps } = setup();
    await steps.start({ stepId: "one", prompt: "p" });
    await steps.start({ stepId: "two", prompt: "q", after: "one" });
    const scheduled = await steps.cancel("two");
    expect(scheduled.step).toMatchObject({ state: "settled", jobStatus: "canceled" });
    const running = await steps.cancel("one");
    expect(running.step).toMatchObject({ state: "settled", jobStatus: "canceled" });
    expect(hub.jobs.get("sub_1")!.status).toBe("canceled");
  });

  it("keeps two projects' step ids apart on one hub", () => {
    const first = setup().steps;
    const second = setup().steps;
    expect(first.idempotencyKey("build")).not.toBe(second.idempotencyKey("build"));
  });
});

describe("supervisor provider", () => {
  it("lists, describes and validates its actions", async () => {
    const { provider } = setup();
    expect((await provider.list({}, context)).map((action) => action.name)).toEqual([
      "start",
      "status",
      "result",
      "cancel",
      "list",
      "ask", "answer",
    ]);
    expect((await provider.list({ query: "cancel" }, context)).map((action) => action.name)).toEqual(["cancel"]);
    await expect(provider.invoke("start", { stepId: "bad id", prompt: "p" }, context)).rejects.toThrow(/stepId must match|Invalid supervisor.start/);
    await expect(provider.invoke("start", { stepId: "s", prompt: "p", extra: 1 }, context)).rejects.toThrow(/Invalid supervisor.start/);
  });

  it("starts a step and lists the ledger by state", async () => {
    const { provider } = setup();
    await provider.invoke("start", { stepId: "s1", prompt: "p" }, context);
    expect(await provider.invoke("list", { state: "launched" }, context)).toMatchObject({ steps: [{ stepId: "s1" }] });
    expect(await provider.invoke("list", { state: "settled" }, context)).toEqual({ steps: [] });
  });
});

describe("supervisor callback receiver", () => {
  const KEY = "k".repeat(64);
  const receivers: SupervisorCallbackReceiver[] = [];
  afterEach(async () => {
    for (const receiver of receivers.splice(0)) await receiver.close();
  });

  const listen = async (steps: SupervisorSteps, options: { port?: number; now?: () => number } = {}) => {
    const receiver = new SupervisorCallbackReceiver({ steps, port: options.port ?? 0, key: KEY, ...(options.now ? { now: options.now } : {}) });
    receivers.push(receiver);
    const bound = await receiver.start();
    return { receiver, bound };
  };

  const post = async (
    receiver: SupervisorCallbackReceiver,
    body: unknown,
    init: { key?: string; method?: string; path?: string } = {},
  ) => {
    const response = await fetch(`http://127.0.0.1:${receiver.address()!.port}${init.path ?? SUPERVISOR_CALLBACK_PATH}`, {
      method: init.method ?? "POST",
      headers: { Authorization: `Bearer ${init.key ?? KEY}`, "Content-Type": "application/json" },
      ...(init.method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  const waitFor = async (check: () => boolean): Promise<void> => {
    const deadline = Date.now() + 2_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("condition not met");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it("creates one private callback key and reuses it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fabric-callback-key-"));
    roots.push(dir);
    const keyPath = path.join(dir, "nested", "supervisor-callback.key");
    const key = loadOrCreateCallbackKey(keyPath);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    // Windows has no POSIX permission bits to check.
    if (process.platform !== "win32") expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(loadOrCreateCallbackKey(keyPath)).toBe(key);
  });

  it.each(["status", "result"])("keeps terminal callbacks ahead of stale %s responses", async (tool) => {
    const { hub, steps } = setup({ callbackTarget: "fabric-steps" });
    await steps.start({ stepId: "race", prompt: "test" });
    Object.assign(hub.jobs.get("sub_1")!, { retry_state: { attempt: 1, maxAttempts: 2, delayMs: 20, startedAtMs: 1000 } });
    hub.beforeResponse = async name => {
      if (name === tool) await steps.settleFromCallback("sub_1", "error", undefined, "provider_policy");
    };
    const observed = tool === "status" ? await steps.refresh("race") : (await steps.result("race", undefined)).step;
    expect(observed).toMatchObject({ state: "settled", jobStatus: "error", terminationReason: "provider_policy" });
    expect(observed.retry).toBeUndefined();
    expect((await steps.refresh("race")).jobStatus).toBe("error");
    expect(hub.launches).toBe(1);
  });

  it("accepts a missing reason from a matching late callback without settling twice", async () => {
    const { hub, steps, store } = setup({ callbackTarget: "fabric-steps" });
    await steps.start({ stepId: "late", prompt: "test" });
    hub.finish("sub_1", "error");
    const settled = await steps.refresh("late");
    await steps.settleFromCallback("sub_1", "error", undefined, "provider_policy");
    expect(steps.get("late")).toMatchObject({ terminationReason: "provider_policy", settledAt: settled.settledAt });
    expect(await store.read({ topic: "fabric.execution" })).toHaveLength(1);
  });

  it("clears a retry when a policy refusal arrives by callback", async () => {
    const { hub, steps } = setup({ callbackTarget: "fabric-steps" });
    await steps.start({ stepId: "policy", prompt: "test" });
    Object.assign(hub.jobs.get("sub_1")!, { retry_state: { attempt: 1, maxAttempts: 2, delayMs: 20, startedAtMs: 1000 } });
    expect((await steps.refresh("policy")).retry).toBeDefined();
    await steps.settleFromCallback("sub_1", "error", undefined, "provider_policy");
    expect(steps.get("policy")?.retry).toBeUndefined();
    expect(steps.get("policy")).toMatchObject({ state: "settled", terminationReason: "provider_policy" });
  });

  it("settles a run step from its callback, idempotently", async () => {
    const { hub, store, steps } = setup({ callbackTarget: "fabric-steps" });
    await steps.start({ stepId: "build", prompt: "build" });
    hub.finish("sub_1", "done");
    expect(await steps.settleFromCallback("sub_1", "done")).toEqual(["build"]);
    expect(steps.get("build")).toMatchObject({ state: "settled", jobStatus: "done" });
    const eventsBefore = (await store.read({ topic: SUPERVISOR_STEP_TOPIC })).length;
    expect(await steps.settleFromCallback("sub_1", "done")).toEqual(["build"]);
    expect((await store.read({ topic: SUPERVISOR_STEP_TOPIC })).length).toBe(eventsBefore);
  });

  it("learns a schedule's child job from the hub when its callback arrives", async () => {
    const { hub, steps } = setup({ callbackTarget: "fabric-steps" });
    await steps.start({ stepId: "build", prompt: "build" });
    await steps.start({ stepId: "ship", prompt: "ship", after: "build" });
    hub.finish("sub_1");
    hub.finish("sub_3", "error");
    expect(await steps.settleFromCallback("sub_3", "error")).toEqual(["ship"]);
    expect(steps.get("ship")).toMatchObject({ jobId: "sub_3", state: "settled", jobStatus: "error" });
  });

  it("accepts only authenticated job.terminal posts on its path", async () => {
    const { steps } = setup({ callbackTarget: "fabric-steps" });
    await steps.start({ stepId: "build", prompt: "build" });
    const { receiver, bound } = await listen(steps);
    expect(bound).toBe(true);
    expect((await post(receiver, {}, { key: "wrong" })).status).toBe(401);
    expect((await post(receiver, {}, { method: "GET" })).status).toBe(405);
    expect((await post(receiver, {}, { path: "/other" })).status).toBe(404);
    expect((await post(receiver, "{not json")).status).toBe(400);
    expect(await post(receiver, { event: "job.started", id: "sub_1", status: "running" })).toEqual({ status: 202, body: { ignored: true } });
    expect(steps.get("build")).toMatchObject({ state: "launched" });
    expect(await post(receiver, { event: "job.terminal", id: "sub_1", status: "done", event_id: "sub_1:completion" }))
      .toEqual({ status: 200, body: { jobId: "sub_1", settled: ["build"] } });
    expect(steps.get("build")).toMatchObject({ state: "settled", jobStatus: "done" });
  });

  it("asks the hub to retry when the ledger write fails", async () => {
    const failing = {
      hasOpenCallbackSteps: () => false,
      reconcileOpen: async () => ({ refreshed: 0, failed: 0 }),
      settleFromCallback: async () => { throw new Error("disk full"); },
    } as unknown as SupervisorSteps;
    const { receiver } = await listen(failing);
    expect((await post(receiver, { event: "job.terminal", id: "sub_9", status: "done" })).status).toBe(503);
  });

  it("keeps the host alive only while it holds the port and a callback step is open", async () => {
    let now = 0;
    const { hub, steps } = setup({ callbackTarget: "fabric-steps" });
    const { receiver } = await listen(steps, { now: () => now });
    expect(receiver.keepAlive()).toBe(false);
    await steps.start({ stepId: "build", prompt: "build" });
    now += 1_000;
    expect(receiver.keepAlive()).toBe(true);
    hub.finish("sub_1");
    await post(receiver, { event: "job.terminal", id: "sub_1", status: "done" });
    expect(receiver.keepAlive()).toBe(false);
  });

  it("leaves the port to the receiver that already holds it", async () => {
    const { steps } = setup({ callbackTarget: "fabric-steps" });
    const first = await listen(steps);
    const second = await listen(steps, { port: first.receiver.address()!.port });
    expect(second.bound).toBe(false);
    expect(second.receiver.bound).toBe(false);
  });

  it("refreshes launched steps once when it starts listening", async () => {
    const { hub, steps } = setup({ callbackTarget: "fabric-steps" });
    await steps.start({ stepId: "build", prompt: "build" });
    hub.finish("sub_1", "done");
    await listen(steps);
    await waitFor(() => steps.get("build")?.state === "settled");
  });

  it("does not launch anything when it receives a callback for an unknown job", async () => {
    const { hub, steps } = setup({ callbackTarget: "fabric-steps" });
    await steps.start({ stepId: "build", prompt: "build" });
    const launches = hub.launches;
    expect(await steps.settleFromCallback("sub_99", "done")).toEqual([]);
    expect(hub.launches).toBe(launches);
    expect(steps.get("build")).toMatchObject({ state: "launched" });
  });
});

describe("supervisor configuration", () => {
  it("is off by default and keeps the callback settings file-only and bounded", () => {
    expect(normalizeFabricConfig({}).supervisor).toEqual({ enabled: false, timeoutMs: 60_000 });
    expect(normalizeFabricConfig({
      supervisor: { enabled: true, callbackTarget: " fabric-steps ", callbackPort: 18_210 },
    }).supervisor).toEqual({ enabled: true, timeoutMs: 60_000, callbackTarget: "fabric-steps", callbackPort: 18_210 });
    for (const callbackPort of [80, 70_000, 1.5, "18210"]) {
      expect(normalizeFabricConfig({ supervisor: { callbackPort } }).supervisor.callbackPort).toBeUndefined();
    }
  });
});

it("withholds launches without confirmed capabilities", async () => {
  const { hub, steps } = setup();
  hub.capabilities = {protocolVersion: 2};
  await expect(steps.start({stepId: "a", prompt:"p"})).rejects.toThrow(/withheld/);
  expect(hub.calls.map(c => c.tool)).toEqual(["capabilities"]);
});

it("filters before applying the ledger limit", async () => {
  const {steps} = setup();
  await steps.start({stepId:"a",prompt:"a"});
  await steps.cancel("a");
  await steps.start({stepId:"z",prompt:"z"});
  expect(steps.list(1,"launched").map(s=>s.stepId)).toEqual(["z"]);
});

it("retries callbacks when schedule resolution is unavailable and never restarts a canceled schedule", async () => {
  const {steps,hub} = setup({callbackTarget:"fabric-steps"});
  await steps.start({stepId:"a",prompt:"a"});
  const follow = {stepId:"b",prompt:"b",after:"a"};
  await steps.start(follow);
  hub.capabilities = {};
  await expect(steps.settleFromCallback("sub_3","done")).rejects.toThrow(/reconcile/);
  await steps.cancel("b");
  const count = hub.calls.length;
  expect((await steps.start(follow)).jobStatus).toBe("canceled");
  expect(hub.calls.length).toBe(count);
});

it("distinguishes delivery from answers and never resends when polling", async () => {
  const { provider, hub } = setup();
  const target = {kind:"agent",id:"agt_test"};
  const receipt = await provider.invoke("ask",{...target,prompt:"question"},context);
  expect(receipt).toEqual({id:"agt_test",requestId:"d1",status:"delivered"});
  expect(hub.calls[0]).toMatchObject({tool:"prompt",args:{mode:"ask",source:{kind:"agent"},sender_session_id:"test"}});
  expect(await provider.invoke("answer",{...target,requestId:"d1"},context)).toMatchObject({text:"answer"});
  await expect(provider.invoke("answer",{...target,requestId:"other"},context)).rejects.toThrow(/mismatched/);
  expect(hub.calls.map(c=>c.tool)).toEqual(["prompt","agent","agent"]);
});

it("uses the existing webhook request format only for exact Grok IDs", async () => {
  const { provider, hub } = setup();
  const input = { kind: "webhook", prompt: "question" };
  await expect(provider.invoke("ask", { ...input, id: "agt_test" }, context)).rejects.toThrow(/exact/);
  expect(hub.calls).toHaveLength(0);
  expect(await provider.invoke("ask", { ...input, id: "grok-review" }, context)).toMatchObject({
    requestId: "g1", status: "answered", text: "external answer",
  });
  expect(hub.calls[0]).toMatchObject({ tool: "prompt", args: { mode: "aside", agent_id: "grok-review" } });
});

it("rejects hub dispatch when a local launch owns the step ID", async () => {
  const { store, steps, hub } = setup();
  await store.put({ key: "execution/steps/review", identity, value: { state: "reserved" } });
  await expect(steps.start({ stepId: "review", prompt: "review" })).rejects.toThrow(/execution\/steps\/review/);
  expect(hub.calls).toHaveLength(0);
});

it("allows only one owner when local and hub claims race across mesh clients", async () => {
  const { store, steps, hub } = setup();
  const local = new MeshStore(store.root, 64 * 1024, 100);
  const claims = await Promise.allSettled([
    steps.start({ stepId: "race", prompt: "review" }),
    local.put({
      key: "execution/steps/race", identity, value: { state: "reserved" },
      ifVersion: 0, ifAbsentKey: "supervisor/steps/race",
    }),
  ]);
  expect(claims.filter(c => c.status === "fulfilled")).toHaveLength(1);
  const hubWon = claims[0].status === "fulfilled";
  expect(hub.launches).toBe(hubWon ? 1 : 0);
  expect(Boolean(store.get("execution/steps/race"))).toBe(!hubWon);
  expect(Boolean(store.get("supervisor/steps/race"))).toBe(hubWon);
});

it("normalizes hub terminal events once across repeated refreshes", async () => {
  const { hub, store, steps } = setup();
  const run = await steps.start({ stepId:"notify", prompt:"private" });
  hub.finish(run.jobId!);
  await steps.refresh("notify");
  await steps.refresh("notify");
  const events = await store.read({topic:"fabric.execution"});
  expect(events.map(event=>event.data)).toEqual([{version:1,owner:"supervisor",id:"notify",status:"completed"}]);
});
