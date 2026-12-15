import type { MeshIdentity, MeshStore } from "./store.js";

// Small, best-effort notifications. The owner's status remains authoritative.
export function notifyExecution(mesh: MeshStore, from: MeshIdentity,
  owner: "omp" | "residency" | "supervisor", id: string, status: string) {
  return mesh.publish({
    topic: "fabric.execution", kind: "execution.terminal", from,
    data: { version: 1, owner, id, status },
  }).catch(() => undefined);
}
