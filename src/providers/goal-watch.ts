import { createHash } from "node:crypto";
import type { FabricInvocationContext } from "../protocol.js";
import type { FabricActorInfo } from "../actors/types.js";
import type { AgentsProvider } from "./agents-provider.js";

const prefix = "Fabric goal supervisor v1\n";
const events = ["agent_end", "tool_error"] as const;
const instructions = (goal: string) => prefix +
  "Review the latest main session event and transcript as an independent observer. " +
  'Return {"action":"silent"} during progress. If stalled or drifting, return {"action":"message","message":"one concrete next step"}. ' +
  'Only when evidence confirms the goal and validation, return {"action":"stop","message":"Goal verified complete."}. ' +
  "Never repeat guidance, request credentials or invent decisions.\nGoal: " + goal;

const actorState = (actor: FabricActorInfo) => ({
  owner: "actor", id: actor.id,
  status: actor.status === "stopped" ? "stopped" : actor.events.length ? "active" : "paused",
  actor,
});

// No background state. Session modes and actor subscriptions own their lifetimes.
export async function supervise(provider: AgentsProvider, args: Record<string, unknown>, context: FabricInvocationContext) {
  const { action, id, execution = "auto" } = args;
  const host = context.extensionContext;
  const modes = host.sessionModes;
  const actors = provider.actorManager;
  const nativeId = (goal: string) => "omp:" + createHash("sha256")
    .update(JSON.stringify([host.sessionManager.getSessionId(), goal])).digest("hex");
  const starting = action === "watch";
  if (!starting && action !== "pause" && action !== "resume" && action !== "inspect" && action !== "stop")
    throw new Error("Unknown supervision action");
  if (Object.keys(args).some(key => !(starting ? ["action", "goal", "execution"] : ["action", "id"]).includes(key)))
    throw new Error("Unsupported supervision option");
  if (!starting && (typeof id !== "string" || !id)) throw new Error("Expected a watch id");
  if (!["auto", "omp", "actor"].includes(String(execution)) || typeof execution !== "string")
    throw new Error("Expected auto, omp or actor execution");
  const goal = typeof args.goal === "string" ? args.goal.trim() : "";
  if (starting && (!goal || goal.length > 8192)) throw new Error("Expected a goal of 1–8192 characters");
  context.signal?.throwIfAborted();

  // A watch created during a tool turn must keep its owner when OMP later becomes idle.
  const existing = starting && execution !== "omp"
    ? actors.list().find(a => a.name === "supervisor" && a.status !== "stopped")
    : undefined;
  if (existing) {
    if (actors.instructions(existing.id) !== instructions(goal)) throw new Error("A different supervisor already exists");
    return actorState(existing);
  }
  const native = starting
    ? execution === "omp" || (execution === "auto" && modes &&
      (modes.getState().goal.status !== "inactive" || host.isIdle()))
    : String(id).startsWith("omp:");
  if (native) {
    if (!modes) throw new Error("OMP session modes unavailable in this host");
    const current = modes.getState().goal;
    const watchId = starting ? nativeId(goal) : String(id);
    const present = current.status !== "inactive";
    if (present && (!current.objective || nativeId(current.objective) !== watchId))
      throw new Error("A different OMP goal is active");
    if (!starting && !present) return { owner: "omp", id: watchId, status: "stopped" };
    if (action === "inspect" || (starting && present) ||
        (action === "pause" && current.status === "paused") ||
        (action === "resume" && current.status === "active"))
      return { owner: "omp", id: watchId, status: current.status };
    const result = await modes.set(starting
      ? { mode: "goal", action: "enter", objective: goal }
      : { mode: "goal", action: action === "stop" ? "drop" : action });
    if (!result.ok) throw new Error("OMP goal " + result.code + ": " + result.message);
    const state = result.state.goal;
    return { owner: "omp", id: watchId, status: state.status === "inactive" ? "stopped" : state.status };
  }

  if (starting) {
    const prompt = instructions(goal);
    return actorState(await provider.invoke("create", {
      name: "supervisor", instructions: prompt, runner: "omp", scope: "session", residency: "session",
      events: [...events], responseMode: "directive", delivery: "steer", triggerTurn: true,
      coalesce: true, tools: ["read", "grep", "find", "ls"], extensions: false,
    }, context) as FabricActorInfo);
  }
  const actor = actors.status(String(id));
  if (actor.id !== id || actor.name !== "supervisor" || !actors.instructions(actor.id).startsWith(prefix))
    throw new Error("Expected a Fabric goal supervisor ID");
  if (action === "inspect" || actor.status === "stopped") return actorState(actor);
  if (action === "stop") return actorState(await actors.stop(actor.id));
  if ((action === "pause") === (actor.events.length === 0)) return actorState(actor);
  return actorState(await actors.setEvents(actor.id, action === "pause" ? [] : [...events]));
}
