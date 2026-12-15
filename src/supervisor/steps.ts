import { notifyExecution } from "../mesh/execution-events.js";
import { stableJsonHash } from "../core/stable-hash.js";
import type { MeshIdentity, MeshStateEntry, MeshStore } from "../mesh/store.js";
import { SupervisorToolError, type SupervisorClient } from "./client.js";

// Durable steps on an omp-supervisor hub, with a step ledger in the project
// mesh. The hub owns execution (job store, SSH machines, schedules, restarts);
// the mesh records only what Fabric asked for and which job answers it.
//
// Exactly-once launch rests on the hub's `idempotency_key`:
//   1. the ledger row is CAS-created as `pending` with the full request;
//   2. the request is sent with key `fabric/<mesh namespace>/<stepId>`;
//   3. the returned job or schedule id is CAS-recorded as `launched`.
// A crash or lost answer between 1 and 3 leaves `pending`; calling `start`
// again resends the stored request verbatim, and the hub returns the original
// job instead of launching a second one. A hub crash mid-launch makes the key
// `indeterminate`, which the ledger records and never retries.

const SUPERVISOR_STEP_PREFIX = "supervisor/steps/";
export const SUPERVISOR_STEP_TOPIC = "fabric.supervisor";
const STEP_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export type SupervisorStepKind = "run" | "schedule";
export type SupervisorStepState = "pending" | "launched" | "settled" | "failed" | "indeterminate";

const counter = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const TERMINAL_JOB_STATUSES = new Set(["done", "error", "canceled"]);

export interface SupervisorStepRecord {
  protocolVersion: 1;
  stepId: string;
  kind: SupervisorStepKind;
  /** The step this one waits for (schedule steps only). */
  after?: string;
  idempotencyKey: string;
  /** Digest of kind + request; a different request under the same stepId is refused. */
  fingerprint: string;
  /** The exact Supervisor arguments, resent verbatim on retry. */
  request: Record<string, unknown>;
  state: SupervisorStepState;
  jobId?: string;
  scheduleId?: string;
  /** Last observed Supervisor job status. */
  jobStatus?: string;
  retry?: { attempt: number; maxAttempts: number; startedAtMs: number; delayMs: number; recoveryAttempt?: number; quotaResetAtMs?: number };
  quotaRecoveries?: number;
  deadline?: string;
  terminationReason?: string;
  error?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
}

export interface SupervisorStartInput {
  stepId: string;
  prompt: string;
  after?: string;
  machine?: string;
  steerable?: boolean;
  model?: string;
  thinking?: string;
  cwd?: string;
  maxTime?: string;
  title?: string;
  tools?: string[];
  maxCost?: number;
}

export interface SupervisorStepsOptions {
  client: SupervisorClient;
  store: MeshStore;
  identity: MeshIdentity;
  callbackTarget?: string;
  /** Called after a step that asked for a completion callback is launched. */
  onCallbackStepLaunched?: (step: SupervisorStepRecord) => void;
}

const CAS_RETRIES = 3;

const isCasConflict = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("compare-and-swap failed");

const stepKey = (stepId: string): string => `${SUPERVISOR_STEP_PREFIX}${stepId}`;

const checkedStepId = (stepId: unknown, field = "stepId"): string => {
  if (typeof stepId !== "string" || !STEP_ID_PATTERN.test(stepId)) {
    throw new Error(`${field} must match ${STEP_ID_PATTERN.source}`);
  }
  return stepId;
};

const asRecord = (entry: MeshStateEntry | undefined): SupervisorStepRecord | undefined => {
  const value = entry?.value;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<SupervisorStepRecord>;
  return record.protocolVersion === 1 && typeof record.stepId === "string"
    ? record as SupervisorStepRecord
    : undefined;
};

const stringField = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** Supervisor refusals that mean "do not resend this key". */
const classifyToolError = (error: SupervisorToolError): SupervisorStepState => {
  if (error.message.includes("still in progress")) return "pending";
  if (error.message.includes("was interrupted by a Supervisor restart")) return "indeterminate";
  return "failed";
};

export class SupervisorSteps {
  readonly #client: SupervisorClient;
  readonly #store: MeshStore;
  readonly #identity: MeshIdentity;
  readonly #callbackTarget: string | undefined;
  readonly #onCallbackStepLaunched: ((step: SupervisorStepRecord) => void) | undefined;
  readonly #namespace: string;

  constructor(options: SupervisorStepsOptions) {
    this.#client = options.client;
    this.#store = options.store;
    this.#identity = options.identity;
    this.#callbackTarget = options.callbackTarget;
    this.#onCallbackStepLaunched = options.onCallbackStepLaunched;
    // Keys are scoped per caller token on the hub, and anonymous callers share
    // one scope; the mesh root keeps two projects' step ids apart.
    this.#namespace = stableJsonHash(options.store.root).slice(0, 16);
  }

  idempotencyKey(stepId: string): string {
    return `fabric/${this.#namespace}/${stepId}`;
  }

  get(stepId: string): SupervisorStepRecord | undefined {
    return asRecord(this.#store.get(stepKey(checkedStepId(stepId))));
  }

  async consult(
    input: { kind: "agent" | "webhook"; id: string } & ({ prompt: string } | { requestId: string }),
    signal?: AbortSignal,
  ) {
    const { id, kind } = input;
    if (!id.startsWith(kind === "agent" ? "agt_" : "grok-")) throw new Error("Expected an exact Supervisor peer ID");
    const from = this.#identity.id;
    const sending = "prompt" in input;
    const response = sending
      ? await this.#client.call("prompt", {
          agent_id: id, text: input.prompt, mode: kind === "agent" ? "ask" : "aside",
          wait_for: "ack", wait_seconds: 10, from, sender_session_id: this.#identity.sessionId,
          source: { kind: "agent", from, route: "supervisor" },
        }, signal)
      : await this.#client.call("agent", { agent_id: id, request_id: input.requestId }, signal);
    const row = (sending ? response : response.request) as Record<string, unknown> | undefined;
    const requestId = row?.request_id ?? row?.delivery_id ?? row?.id;
    if (!row || typeof requestId !== "string" || !requestId || typeof row.status !== "string" ||
        (!sending && requestId !== input.requestId)) throw new Error("Missing or mismatched Supervisor consultation");
    const text = row.answer ?? row.result;
    return {
      id, requestId, status: row.status,
      ...((row.status === "answered" || row.status === "acked") && typeof text === "string" && text ? { text } : {}),
      ...(typeof row.error === "string" ? { error: row.error } : {}),
      ...(row.truncated === true ? { truncated: true } : {}),
    };
  }

  list(limit = 100, state?: SupervisorStepState): SupervisorStepRecord[] {
    return this.#store
      .scan(SUPERVISOR_STEP_PREFIX)
      .map(asRecord)
      .filter((record): record is SupervisorStepRecord => record !== undefined)
      .filter((record) => state === undefined || record.state === state)
      .slice(0, Math.max(1, Math.min(Math.floor(limit), this.#store.maxReadEvents)))
      .map((record) => structuredClone(record));
  }

  /** Starts a step, or resumes one whose launch was never confirmed. */
  async start(input: SupervisorStartInput, signal?: AbortSignal): Promise<SupervisorStepRecord> {
    const stepId = checkedStepId(input.stepId);
    const { kind, request } = this.#request(stepId, input);
    const fingerprint = stableJsonHash({ kind, request: { ...request, idempotency_key: undefined } });
    const key = stepKey(stepId);
    const entry = this.#store.get(key);
    const existing = asRecord(entry);
    if (entry && !existing) throw new Error(`Mesh key ${key} holds a value that is not a supervisor step`);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new Error(`Step ${stepId} was already started with a different request; use a new stepId`);
      }
      if (existing.state === "indeterminate") {
        throw new Error(
          `Step ${stepId} is indeterminate: the Supervisor restarted mid-launch, so a job may or may not exist. Inspect Supervisor jobs, then use a new stepId.`,
        );
      }
      if (existing.state === "launched" || existing.state === "settled" || existing.scheduleId !== undefined) return existing;
      return this.#launch(existing, entry!.version, signal);
    }
    const now = Date.now();
    const record: SupervisorStepRecord = {
      protocolVersion: 1,
      stepId,
      kind,
      ...(input.after !== undefined ? { after: input.after } : {}),
      idempotencyKey: this.idempotencyKey(stepId),
      fingerprint,
      request,
      state: "pending",
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.#store.put({
      key, value: record, identity: this.#identity, ifVersion: 0,
      ifAbsentKey: "execution/steps/" + stepId,
    });
    await this.#publish("step.pending", record);
    return this.#launch(record, created.version, signal);
  }

  /** Reads the hub's view of a step and records it. Never launches anything. */
  async refresh(stepId: string, signal?: AbortSignal): Promise<SupervisorStepRecord> {
    const { record, version } = this.#required(stepId);
    if (record.state === "pending" || record.state === "indeterminate") return record;
    if ((record.state === "failed" || record.state === "settled") && record.jobId === undefined) return record;
    let next = record;
    if (record.kind === "schedule" && record.jobId === undefined) {
      // The same key and arguments replay the stored schedule: the hub
      // returns its current status and, once fired, the child job.
      const receipt = await this.#client.call("schedule", record.request, signal);
      const childJobId = stringField(receipt.child_job_id);
      const scheduleStatus = stringField(receipt.status);
      next = {
        ...record,
        ...(childJobId ? { jobId: childJobId } : {}),
        ...(scheduleStatus === "canceled" ? { state: "settled" as const, jobStatus: "canceled", settledAt: Date.now() } : {}),
        ...(scheduleStatus === "failed"
          ? { state: "failed" as const, error: stringField(receipt.error) ?? `schedule ${scheduleStatus}` }
          : {}),
      };
    }
    if (next.jobId !== undefined && next.state !== "failed") {
      const status = await this.#client.call("status", { job_id: next.jobId }, signal);
      next = this.#observeJob(next, stringField(status.status), status);
    }
    try {
      return await this.#save(record, version, next);
    } catch (error) {
      if (!isCasConflict(error)) throw error;
      // A callback can settle the same job while the hub status is in flight.
      const current = this.#required(stepId).record;
      if (current.state === "settled" && current.jobId === next.jobId) return current;
      throw error;
    }
  }

  /** Reads a step's job result; a terminal job settles the step. */
  async result(stepId: string, maxChars: number | undefined, signal?: AbortSignal): Promise<{
    step: SupervisorStepRecord;
    result: Record<string, unknown>;
  }> {
    let step = await this.refresh(stepId, signal);
    if (step.jobId === undefined) {
      throw new Error(`Step ${stepId} has no Supervisor job yet (state ${step.state})`);
    }
    const result = await this.#client.call("result", {
      job_id: step.jobId,
      ...(maxChars !== undefined ? { max_chars: maxChars } : {}),
    }, signal);
    step = await this.#update(stepId, current =>
      current.jobId === step.jobId ? this.#observeJob(current, stringField(result.status), result) : current);
    return { step, result };
  }

  /** Cancels a step's job, or its schedule while it has not fired. */
  async cancel(stepId: string, signal?: AbortSignal): Promise<{
    step: SupervisorStepRecord;
    response: Record<string, unknown>;
  }> {
    const { record } = this.#required(stepId);
    let response: Record<string, unknown>;
    if (record.jobId !== undefined) {
      response = await this.#client.call("cancel", { job_id: record.jobId, ...this.#linkage() }, signal);
    } else if (record.scheduleId !== undefined) {
      response = await this.#client.call("cancel", { schedule_id: record.scheduleId }, signal);
      const current = this.#required(stepId);
      const step = await this.#save(current.record, current.version, {
        ...current.record,
        state: "settled",
        jobStatus: "canceled",
        settledAt: Date.now(),
      });
      return { step, response };
    } else {
      throw new Error(`Step ${stepId} has nothing to cancel yet (state ${record.state})`);
    }
    return { step: await this.refresh(stepId, signal), response };
  }

  /** Launched steps that asked the hub for a completion callback. */
  hasOpenCallbackSteps(): boolean {
    return this.#scan().some((record) => record.state === "launched" && record.request.notify_on_completion === true);
  }

  /**
   * Applies one `job.terminal` callback. Steps already linked to the job settle
   * directly; when none is, launched schedule steps are refreshed once, because
   * a schedule's child job id is only learned from the hub. Idempotent: a
   * repeated callback finds the step settled and changes nothing.
   */
  async settleFromCallback(jobId: string, status: string, signal?: AbortSignal, reason?: unknown): Promise<string[]> {
    const linked = this.#scan().filter((record) => record.jobId === jobId);
    if (linked.length === 0) {
      let unresolved = false;
      for (const record of this.#scan()) {
        if (record.state === "pending" && record.request.notify_on_completion === true) unresolved = true;
        if (record.kind !== "schedule" || record.state !== "launched" || record.jobId !== undefined) continue;
        const refreshed = await this.refresh(record.stepId, signal).catch(() => {
          unresolved = true;
          return undefined;
        });
        if (refreshed?.jobId === jobId) linked.push(refreshed);
      }
      if (!linked.length && unresolved) throw new Error("Cannot yet reconcile Supervisor callback");
    }
    const settled: string[] = [];
    for (const record of linked) {
      const next = await this.#update(record.stepId, (current) =>
        current.jobId === jobId && (current.state === "launched" ||
          (current.state === "settled" && current.jobStatus === status && !current.terminationReason))
          ? this.#observeJob(current, status, { termination_reason: reason })
          : current);
      if (next.state === "settled") settled.push(next.stepId);
    }
    return settled;
  }

  /** Refreshes every launched step once; used when a callback receiver starts. */
  async reconcileOpen(signal?: AbortSignal): Promise<{ refreshed: number; failed: number }> {
    let refreshed = 0;
    let failed = 0;
    for (const record of this.#scan()) {
      if (record.state !== "launched") continue;
      try {
        await this.refresh(record.stepId, signal);
        refreshed++;
      } catch {
        failed++;
      }
    }
    return { refreshed, failed };
  }

  #scan(): SupervisorStepRecord[] {
    return this.#store
      .listAll(SUPERVISOR_STEP_PREFIX)
      .map(asRecord)
      .filter((record): record is SupervisorStepRecord => record !== undefined);
  }

  async #update(
    stepId: string,
    mutate: (record: SupervisorStepRecord) => SupervisorStepRecord,
  ): Promise<SupervisorStepRecord> {
    for (let attempt = 1; ; attempt++) {
      const { record, version } = this.#required(stepId);
      try {
        return await this.#save(record, version, mutate(record));
      } catch (error) {
        if (!isCasConflict(error) || attempt >= CAS_RETRIES) throw error;
      }
    }
  }

  #request(stepId: string, input: SupervisorStartInput): {
    kind: SupervisorStepKind;
    request: Record<string, unknown>;
  } {
    if (typeof input.prompt !== "string" || input.prompt.trim() === "") throw new Error("prompt is required");
    const common: Record<string, unknown> = {
      prompt: input.prompt,
      ...(input.steerable !== undefined ? { steerable: input.steerable } : {}),
      title: input.title ?? `fabric:${stepId}`,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.maxTime !== undefined ? { max_time: input.maxTime } : {}),
      ...(this.#callbackTarget
        ? { notify_on_completion: true, parent_agent_id: this.#callbackTarget }
        : {}),
      idempotency_key: this.idempotencyKey(stepId),
    };
    if (input.after !== undefined) {
      const after = checkedStepId(input.after, "after");
      if (after === stepId) throw new Error("A step cannot wait for itself");
      if (input.machine !== undefined || input.tools !== undefined || input.maxCost !== undefined) {
        throw new Error("A step with after inherits machine, tools and maxCost from the step it waits for");
      }
      const target = this.get(after);
      if (!target?.jobId) {
        throw new Error(`Step ${after} has no Supervisor job yet; start it before steps that wait for it`);
      }
      return { kind: "schedule", request: { ...common, job_id: target.jobId, resume: false } };
    }
    return {
      kind: "run",
      request: {
        ...common,
        ...(input.machine !== undefined ? { machine: input.machine } : {}),
        ...(input.tools !== undefined ? { tools: input.tools } : {}),
        ...(input.maxCost !== undefined ? { max_cost: input.maxCost } : {}),
        ...this.#linkage(),
      },
    };
  }

  #linkage(): Record<string, unknown> {
    const sessionId = this.#identity.sessionId;
    return sessionId ? { parent_session_id: sessionId, root_session_id: sessionId } : {};
  }

  async #launch(
    record: SupervisorStepRecord,
    version: number,
    signal?: AbortSignal,
  ): Promise<SupervisorStepRecord> {
    const tool = record.kind === "schedule" ? "schedule" : "run";
    let receipt: Record<string, unknown>;
    try {
      receipt = await this.#client.call(tool, record.request, signal);
    } catch (error) {
      if (error instanceof SupervisorToolError) {
        const state = classifyToolError(error);
        await this.#save(record, version, { ...record, state, error: error.message, attempts: record.attempts + 1 });
      }
      // A transport failure leaves the row pending: the call may have landed,
      // and resending the same key is safe.
      throw error;
    }
    const jobId = stringField(record.kind === "schedule" ? receipt.child_job_id : receipt.job_id);
    const scheduleId = stringField(receipt.schedule_id);
    const jobStatus = record.kind === "run" ? stringField(receipt.status) : undefined;
    const next: SupervisorStepRecord = {
      ...record,
      state: "launched",
      attempts: record.attempts + 1,
      ...(jobId ? { jobId } : {}),
      ...(scheduleId ? { scheduleId } : {}),
      ...(jobStatus ? { jobStatus } : {}),
    };
    delete next.error;
    if (record.kind === "run" && !jobId) {
      throw new Error(`Supervisor run returned no job id for step ${record.stepId}`);
    }
    if (record.kind === "schedule" && !scheduleId) throw new Error("Supervisor returned no schedule id");
    const saved = await this.#save(record, version, next);
    if (saved.request.notify_on_completion === true) {
      try {
        this.#onCallbackStepLaunched?.(saved);
      } catch {
        // The receiver is best-effort; status and result still settle the step.
      }
    }
    return saved;
  }

  #observeJob(record: SupervisorStepRecord, status: string | undefined, payload: Record<string, unknown>): SupervisorStepRecord {
    // A delayed status or result must never reopen a settled job.
    if (!status || (record.state === "settled" && record.jobStatus !== status)) return record;
    const terminal = TERMINAL_JOB_STATUSES.has(status);
    const next = { ...record };
    // Only the hub resumes workers. Retain timing, never raw provider diagnostics.
    if (terminal || "retry_state" in payload) delete next.retry;
    if (status === "running" && payload.retry_state && typeof payload.retry_state === "object") {
      const { attempt, maxAttempts, startedAtMs, delayMs, recoveryAttempt, quotaResetAtMs } =
        payload.retry_state as Record<string, unknown>;
      if (counter(attempt) && counter(maxAttempts) && counter(startedAtMs) && counter(delayMs)) {
        next.retry = { attempt, maxAttempts, startedAtMs, delayMs,
          ...(counter(recoveryAttempt) ? { recoveryAttempt } : {}),
          ...(counter(quotaResetAtMs) ? { quotaResetAtMs } : {}) };
      }
    }
    if (counter(payload.quota_recoveries)) next.quotaRecoveries = payload.quota_recoveries;
    if (typeof payload.deadline === "string" && payload.deadline.length <= 40 && Number.isFinite(Date.parse(payload.deadline)))
      next.deadline = payload.deadline;
    if (terminal && typeof payload.termination_reason === "string" && /^[a-z0-9_]{1,64}$/.test(payload.termination_reason))
      next.terminationReason = payload.termination_reason;
    return {
      ...next,
      jobStatus: status,
      ...(terminal && record.state !== "settled"
        ? { state: "settled" as const, settledAt: Date.now() }
        : {}),
    };
  }

  #required(stepId: string): { record: SupervisorStepRecord; version: number } {
    const key = stepKey(checkedStepId(stepId));
    const entry = this.#store.get(key);
    const record = asRecord(entry);
    if (!entry || !record) throw new Error(`Unknown supervisor step ${stepId}`);
    return { record, version: entry.version };
  }

  async #save(
    previous: SupervisorStepRecord,
    version: number,
    next: SupervisorStepRecord,
  ): Promise<SupervisorStepRecord> {
    if (stableJsonHash(previous) === stableJsonHash(next)) return previous;
    const value = { ...next, updatedAt: Date.now() };
    await this.#store.put({ key: stepKey(next.stepId), value, identity: this.#identity, ifVersion: version });
    if (previous.state !== value.state) {
      await this.#publish(`step.${value.state}`, value);
      if (value.state === "settled" || value.state === "failed") {
        const status = value.jobStatus === "done" ? "completed" : value.jobStatus === "canceled" ? "stopped" : "failed";
        await notifyExecution(this.#store, this.#identity, "supervisor", value.stepId, status);
      }
    }
    return value;
  }

  async #publish(kind: string, record: SupervisorStepRecord): Promise<void> {
    try {
      await this.#store.publish({
        topic: SUPERVISOR_STEP_TOPIC,
        kind,
        from: this.#identity,
        data: {
          stepId: record.stepId,
          state: record.state,
          ...(record.jobId ? { jobId: record.jobId } : {}),
          ...(record.scheduleId ? { scheduleId: record.scheduleId } : {}),
          ...(record.jobStatus ? { jobStatus: record.jobStatus } : {}),
          ...(record.error ? { error: record.error } : {}),
        },
      });
    } catch {
      // The ledger row is the source of truth; the event is best-effort.
    }
  }
}
