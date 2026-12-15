import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";
import type { AgentManager } from "../agents/manager.js";
import type { AgentHandleInfo, AgentRunRequest } from "../agents/types.js";
import { writeJsonAtomic } from "../core/atomic-write.js";
import { runAbortable } from "../async-settlement.js";
import { RESIDENT_HOST_FORMAT, type ResidentAgentMetadata, type ResidentHostConfig } from "./protocol.js";

interface Pending {
  id: string;
  after: string;
  rootId: string;
  request: AgentRunRequest;
  phase: "waiting" | "dispatching";
  createdAt: number;
  retries: number;
}
interface Active {
  record: Pending;
  controller: AbortController;
  foreground: boolean;
  ready: Promise<void>;
  resolve: () => void;
}

const valid = (id: string) => /^[a-f0-9]{32}$/.test(id);
const terminal = new Set(["completed", "failed", "timed_out", "stopped"]);

// Only the lock-holding resident host writes this queue. A dispatching record
// means the worker might already exist, even if its acknowledgement was lost.
export class ResidentDependencies {
  readonly #pending = new Map<string, Active>();
  readonly #dir: string;
  #closed = false;

  constructor(
    readonly config: ResidentHostConfig,
    readonly agents: AgentManager,
    readonly launch: (request: AgentRunRequest, id: string, signal: AbortSignal) => Promise<AgentHandleInfo>,
    readonly notify: (id: string, status: string) => void,
  ) {
    this.#dir = path.join(config.residencyRoot, "pending");
  }

  get active() { return this.#pending.size > 0; }
  #file(id: string) { return path.join(this.#dir, id + ".json"); }
  #metadata(id: string) { return path.join(this.config.residencyRoot, "agents", id + ".json"); }
  #run(id: string) { return path.join(this.config.residencyRoot, "runs", id); }
  #status(id: string): string | undefined {
    try {
      const row = JSON.parse(fs.readFileSync(path.join(this.#run(id), "status.json"), "utf8"));
      return row.id === id ? row.status : undefined;
    } catch { return undefined; }
  }

  #register(record: Pending): Active {
    let resolve!: () => void;
    const ready = new Promise<void>(done => { resolve = done; });
    const entry = { record, ready, resolve, foreground: false, controller: new AbortController() };
    this.#pending.set(record.id, entry);
    return entry;
  }

  #placeholder(record: Pending) {
    const { id, request, createdAt } = record;
    const handle: AgentHandleInfo = {
      id, name: request.name || "Dependent agent", residency: "durable", status: "queued",
      cwd: request.cwd ?? this.config.cwd, runner: request.runner ?? this.config.agents.runner,
      transport: request.transport ?? this.config.agents.transport,
    };
    fs.mkdirSync(this.#run(id), { recursive: true, mode: 0o700 });
    writeJsonAtomic(this.#metadata(id), {
      format: RESIDENT_HOST_FORMAT, rootId: this.config.rootId, id,
      handle, runDirectory: this.#run(id), createdAt, updatedAt: Date.now(),
    } satisfies ResidentAgentMetadata);
    return handle;
  }

  enqueue(request: AgentRunRequest, id: string, after: string, retries: number) {
    if (!valid(id) || !valid(after) || after === id || !fs.existsSync(this.#metadata(after)))
      throw new Error("Expected a resident prerequisite in this root");
    if (!Number.isInteger(retries) || retries < 0 || retries > 6)
      throw new Error("Recovery retries must be an integer from 0 to 6");
    if (fs.existsSync(this.#metadata(id)) || fs.existsSync(this.#file(id)) || fs.existsSync(this.#run(id)))
      throw new Error("Resident ID already in use");
    const record: Pending = { id, after, request, retries, rootId: this.config.rootId,
      phase: "waiting", createdAt: Date.now() };
    writeJsonAtomic(this.#file(id), record);
    const handle = this.#placeholder(record);
    this.#start(this.#register(record));
    return handle;
  }

  recover() {
    if (!fs.existsSync(this.#dir)) return;
    for (const name of fs.readdirSync(this.#dir)) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
      let row: Pending;
      try {
        row = JSON.parse(fs.readFileSync(path.join(this.#dir, name), "utf8"));
      } catch {
        console.warn("Unreadable resident dependency", name);
        continue;
      }
      if (!row || typeof row.request?.task !== "string" || row.rootId !== this.config.rootId || name !== row.id + ".json" ||
          !valid(row.after) || row.after === row.id || !Number.isInteger(row.retries) ||
          row.retries < 0 || row.retries > 6 || !["waiting", "dispatching"].includes(row.phase)) {
        console.warn("Invalid resident dependency", name);
        continue;
      }
      if (!fs.existsSync(this.#metadata(row.id))) this.#placeholder(row);
      this.#register(row);
    }
    // Register every link before resolving any of them, regardless of file order.
    for (const item of this.#pending.values()) this.#start(item);
  }

  foreground(id: string) {
    const item = this.#pending.get(id);
    if (item) item.foreground = true;
    return !!item;
  }

  async cancel(id: string) {
    const item = this.#pending.get(id);
    if (item) {
      item.controller.abort();
      await item.ready;
    }
    if (this.agents.runDirectory(id)) await this.agents.stop(id);
    else if (!item) throw new Error("Unknown pending resident agent");
  }

  async close() {
    this.#closed = true;
    const items = [...this.#pending.values()];
    for (const item of items) item.controller.abort();
    await Promise.all(items.map(item => item.ready));
  }

  #start(item: Active) {
    void this.#dispatch(item).catch(error => {
      if (this.#closed) return;
      const { id, phase } = item.record;
      if (phase === "dispatching") {
        if (!this.agents.runDirectory(id)) {
          const metadata: ResidentAgentMetadata = JSON.parse(fs.readFileSync(this.#metadata(id), "utf8"));
          metadata.interrupted = "Launch outcome indeterminate for " + id + ". Inspect the original run before resubmitting. " + String(error);
          writeJsonAtomic(this.#metadata(id), metadata);
        }
        fs.unlinkSync(this.#file(id));
        return;
      }
      this.#finish(item, item.controller.signal.aborted ? "stopped" : "failed", String(error));
    }).catch(error => console.warn("Could not persist dependency outcome", error)).finally(() => {
      this.#pending.delete(item.record.id);
      item.resolve();
    });
  }

  #finish(item: Active, status: "failed" | "stopped", error: string) {
    const { id, createdAt } = item.record;
    const now = Date.now();
    writeJsonAtomic(path.join(this.#run(id), "status.json"), {
      ...this.#placeholder(item.record), status, error, task: "", startedAt: createdAt,
      updatedAt: now, finishedAt: now, text: "", turns: 0, toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    });
    fs.unlinkSync(this.#file(id));
    this.notify(id, status);
  }

  async #dispatch(item: Active) {
    const row = item.record;
    const { id, after, request } = row;
    const signal = item.controller.signal;
    if (terminal.has(this.#status(id) ?? "")) {
      fs.unlinkSync(this.#file(id));
      return;
    }
    if (row.phase === "dispatching")
      throw new Error("Host restarted during dispatch.");
    const parent = this.#pending.get(after);
    if (parent) {
      parent.foreground = true;
      await runAbortable(signal, () => parent.ready);
    }
    let status = this.agents.runDirectory(after)
      ? (await runAbortable(signal, () => this.agents.wait(after))).status
      : this.#status(after);
    // Only retry observing an orphaned prerequisite. Never retry its side effects.
    for (let n = 0; !terminal.has(status ?? "") && n < row.retries; n++) {
      await delay(250 * 2 ** n, undefined, { signal });
      status = this.#status(after);
    }
    signal.throwIfAborted();
    if (status !== "completed") throw new Error("Dependency " + after + " did not complete successfully: " + (status ?? "unknown"));
    row.phase = "dispatching";
    writeJsonAtomic(this.#file(id), row);
    let handle: AgentHandleInfo;
    try {
      handle = await this.launch(request, id, signal);
    } catch (error) {
      // AgentManager writes task.txt before starting any transport. Only a
      // rejection from this live attempt can prove that dispatch never began.
      if (!this.agents.runDirectory(id) && !fs.existsSync(path.join(this.#run(id), "task.txt")) &&
          !fs.existsSync(path.join(this.#run(id), "status.json"))) {
        this.#finish(item, signal.aborted ? "stopped" : "failed", String(error));
        return;
      }
      throw error;
    }
    if (item.foreground) this.agents.markForeground(handle.id);
    fs.unlinkSync(this.#file(id));
  }
}
