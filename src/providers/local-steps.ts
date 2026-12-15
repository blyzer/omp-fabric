import type { AgentHandleInfo, AgentRunRequest } from "../agents/types.js";
import { runAbortable, throwIfAborted } from "../async-settlement.js";
import { stableJsonHash } from "../core/stable-hash.js";
import type { MeshStore } from "../mesh/store.js";
import type { AgentsProvider } from "./agents-provider.js";

const keyFor = (step: string) => "execution/steps/" + step;
const stepName = (value: unknown): string => {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value))
    throw new Error("Invalid local step or dependency ID");
  return value;
};

interface Entry {
  format: 1;
  fingerprint: string;
  state: "reserved" | "launched";
  owner: "session" | "durable";
  id?: string;
}

function lookup(mesh: MeshStore, step: string): Entry | undefined {
  const row = mesh.get(keyFor(step));
  if (!row) return undefined;
  const entry = row.value as Entry;
  if (entry?.format !== 1 || typeof entry.fingerprint !== "string")
    throw new Error("Invalid local step ledger entry for " + step);
  return entry;
}

function launched(entry: Entry, step: string): string {
  if (entry.state !== "launched" || !entry.id)
    throw new Error("Step " + step + " is reserved. Launch is in progress or unconfirmed. Inspect agents before retrying.");
  return entry.id;
}

// Wait only while the caller is alive. No scheduled work survives an aborted wait.
async function dependency(provider: AgentsProvider, after: string, signal?: AbortSignal) {
  const { mesh, meshConfig } = provider.actorManager;
  const prior = meshConfig.enabled && !/^[a-f0-9]{32}$/.test(after) ? lookup(mesh, after) : undefined;
  const id = prior ? launched(prior, after) : after;
  const status = provider.residency?.hasAgent(id)
    ? await provider.residency.dependencyStatus(id, signal)
    : (await runAbortable(signal, () => provider.manager.wait(id))).status;
  if (status !== "completed") throw new Error("Dependency " + after + " ended with " + status);
}

function replay(provider: AgentsProvider, entry: Entry, step: string, fingerprint: string) {
  if (entry.fingerprint !== fingerprint) throw new Error("Different request already owns local step " + step);
  const id = launched(entry, step);
  if (entry.owner === "session") return provider.manager.currentHandle(id);
  if (entry.owner !== "durable" || !provider.residency?.hasAgent(id))
    throw new Error("Resident owner unavailable for local step " + step);
  return provider.residency.currentHandle(id);
}

export async function localStep(provider: AgentsProvider, args: Record<string, unknown>, request: AgentRunRequest,
  launch: () => Promise<AgentHandleInfo>, signal?: AbortSignal) {
  const { mesh, meshConfig, identity } = provider.actorManager;
  const step = args.stepId === undefined ? undefined : stepName(args.stepId);
  const after = args.after === undefined ? undefined : stepName(args.after);
  throwIfAborted(signal);
  if (!step) {
    if (after) await dependency(provider, after, signal);
    throwIfAborted(signal);
    return launch();
  }
  if (!meshConfig.enabled) throw new Error("Keyed local steps require the Fabric mesh");
  if (/^[a-f0-9]{32}$/.test(step)) throw new Error("Local step IDs cannot resemble agent IDs");
  if (request.residency === "durable" && !provider.residency)
    throw new Error("Durable residency requires a trusted project with Fabric mesh persistence enabled");
  if (step === after) throw new Error("A local step cannot depend on itself");
  const hubKey = "supervisor/steps/" + step;
  if (mesh.get(hubKey))
    throw new Error("Existing Supervisor step. Pin provider to supervisor to resume it.");
  const fingerprint = stableJsonHash({ request, after });
  const existing = lookup(mesh, step);
  if (existing) return replay(provider, existing, step, fingerprint);
  if (after) await dependency(provider, after, signal);
  throwIfAborted(signal);
  // Claim immediately before dispatch. A missing acknowledgement leaves a reservation.
  const key = keyFor(step);
  const value: Entry = { format: 1, fingerprint, state: "reserved", owner: request.residency ?? "session" };
  let version: number;
  try {
    ({ version } = await mesh.put({ key, identity, value, ifVersion: 0, ifAbsentKey: hubKey }));
  } catch (error) {
    const winner = lookup(mesh, step);
    if (!winner) throw error;
    return replay(provider, winner, step, fingerprint);
  }
  throwIfAborted(signal);
  const handle = await launch();
  await mesh.put({ key, identity, ifVersion: version, value: { ...value, state: "launched", id: handle.id } });
  return handle;
}
