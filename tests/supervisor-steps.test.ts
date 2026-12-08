import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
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
      text = JSON.stringify(this.#handle(name, args));
    } catch (error) {
      isError = true;
      text = error instanceof Error ? error.message : String(error);
    }
    if (this.loseNextAnswer) {
      this.loseNextAnswer = false;
      throw new TypeError("socket hang up");
    }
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
        return { job_id: args.job_id, status: job.status };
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
  const sources = (env: Record<string, string>, files: Record<string, string> = {}) => ({
    env,
    home: "/home/u",
    readFile: (filePath: string) => files[filePath],
  });

  it("uses the local hub and its registry token when nothing is configured", () => {
    const resolved = resolveSupervisorEndpoint(sources({}, { "/home/u/.omp/supervisor/registry-token": "local-token\n" }));
    expect(resolved).toEqual({
      mcpUrl: "http://127.0.0.1:18200/mcp",
      headers: { Authorization: "Bearer local-token" },
    });
  });

  it("prefers environment over the connection file and never reads the local token for a remote hub", () => {
    const resolved = resolveSupervisorEndpoint(sources(
      { SUPERVISOR_URL: "https://hub.example/", SUPERVISOR_CALLER_TOKEN: "caller" },
      {
        "/home/u/.omp/agent/supervisor-connection.json": JSON.stringify({ url: "https://other.example", token: "file-token" }),
        "/home/u/.omp/supervisor/registry-token": "local-token",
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
    expect(hub.calls[0]!.args).toMatchObject({
      machine: "mac",
      idempotency_key: steps.idempotencyKey("build"),
      root_session_id: "test",
    });
    expect(await steps.start({ stepId: "build", prompt: "run the build", machine: "mac" })).toEqual(step);
    expect(hub.calls).toHaveLength(1);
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
    expect(scheduled.step).toMatchObject({ state: "failed", error: "schedule canceled" });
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
