import type { completeSimple } from "@oh-my-pi/pi-ai";
import type { FabricInvocationContext } from "../protocol.js";

export async function consultModel(
  args: Record<string, unknown>,
  context: FabricInvocationContext,
  complete?: typeof completeSimple,
) {
  if (Object.keys(args).some(key => !["prompt", "provider", "model"].includes(key))) {
    throw new Error("Unknown model consultation argument");
  }
  const { prompt, provider, model } = args;
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 65536) {
    throw new Error("Consultation requires a prompt of 1–65536 characters");
  }
  for (const value of [provider, model]) {
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new Error("Provide an exact provider or model from agents.models()");
    }
  }
  const { modelRegistry, model: current, sessionManager } = context.extensionContext;
  const available = modelRegistry.getAvailable();
  const matches = available.filter(m =>
    (provider === undefined || m.provider === provider) &&
    (model === undefined || m.id === model || m.provider + "/" + m.id === model));
  // Never send an ambiguous request to an arbitrary provider or a fuzzy match.
  const active = matches.find(m => m.provider === current?.provider && m.id === current.id);
  const selected = model === undefined && active ? active :
    (provider !== undefined || model !== undefined) && matches.length === 1 ? matches[0] : undefined;
  if (!selected) throw new Error("No unique available model. Select an exact key from agents.models({runner:'omp'})");
  context.signal?.throwIfAborted();
  const infer = complete ?? (await import("@oh-my-pi/pi-ai")).completeSimple;
  const reply = await infer(selected, {
    messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
  }, {
    apiKey: modelRegistry.resolver(selected, sessionManager.getSessionId()),
    ...(context.signal ? { signal: context.signal } : {}),
  });
  if (reply.stopReason === "error" || reply.stopReason === "aborted") {
    throw new Error("Consultation " + reply.stopReason + " for " + selected.provider + "/" + selected.id);
  }
  const text = reply.content.filter(block => block.type === "text").map(block => block.text).join("\n");
  if (!text.trim()) throw new Error("Consultation returned no text");
  return { text, provider: selected.provider, model: selected.id, usage: reply.usage, stopReason: reply.stopReason };
}
