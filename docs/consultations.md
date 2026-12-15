# Asking a model, actor or peer

Inside Fabric code, `ask` sends a question to one destination. Use OMP's separate human-input tool outside Fabric when you need a person to decide.

## One model call

Use `await agents.models({ runner: "omp" })` to discover the provider, id and key from the current OMP registry. The following example uses Google. Select the exact provider returned for Anthropic, OpenAI, or any other configured backend in the same way.

```ts
const models = await agents.models({ runner: "omp" });
const choices = models.filter(m => m.provider === "google");
if (choices.length !== 1) return choices;
const review = await ask({ model: choices[0].key, prompt: "Which edge cases matter for a leap year check?" });
return review.text;
```

With no selector, Fabric uses the current available model. A provider alone selects the current model if it belongs to that provider, otherwise it must identify one available model. Ambiguous or unavailable selections fail. You can also supply both provider and model ID. Fabric uses OMP's credential resolver and sends only your prompt, with no tools or transcript. Normal provider charges may apply. Check stopReason for incomplete text. This route needs no Supervisor hub.

## Other destinations

- `await ask({ prompt, target: { kind: "actor", id } })` uses the existing Fabric actor and returns its actor message.
- `await ask({ prompt, target: { kind: "adapter", ref, args } })` calls a discovered tool through the normal Fabric tool bridge with the supplied arguments plus prompt. Choose a ref that accepts prompt and check its result schema. MCP and extension tools retain their normal permissions.
- For a registered Supervisor agent, enable mesh and supervisor in Fabric and set `SUPERVISOR_ACCEPT_ASKS=1` on the receiving interactive client before starting it. Select an exact registered ID with the ask capability. For the existing Grok webhook, select kind webhook and an exact configured grok-* ID. Only the latter needs the hub's grok_asks service.

```ts
const target = { kind: "agent", id: "agt_REPLACE_WITH_EXACT_ID" } as const;
const receipt = await ask({ prompt: "What is the current test result?", target });
return receipt;
```

The hub waits up to ten seconds for a reply. A queued or delivered receipt has no answer yet. Save the returned requestId and use `await supervisor.answer({ ...target, requestId })` later while the hub retains the request. Check status, error and truncated. Sending again creates a new question. Questions have no execution idempotency key. If a transport error loses the receipt, check the hub history before resending.
