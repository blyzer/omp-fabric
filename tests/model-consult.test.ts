import { expect, it, vi } from "vitest";
import { consultModel } from "../src/providers/model-consult.js";
import type { FabricInvocationContext } from "../src/protocol.js";

it("uses OMP for exact model selection and sends only the supplied question", async () => {
  const models = ["google","anthropic","openai"].map(provider => ({ provider, id:"shared" }));
  const resolver = vi.fn(() => "test");
  const context = { extensionContext: {
    modelRegistry: { getAvailable: () => models, resolver }, model: models[0],
    sessionManager: { getSessionId: () => "s" },
  }} as unknown as FabricInvocationContext;
  const complete = vi.fn(async () => ({ stopReason:"stop", content:[{type:"text",text:"ok"}] }));
  const run = (args: Record<string,string>) => consultModel({prompt:"question",...args},context,complete as never);
  await expect(run({model:"shared"})).rejects.toThrow(/unique/);
  await expect(run({provider:"missing"})).rejects.toThrow(/unique/);
  expect(complete).not.toHaveBeenCalled();
  for (const model of models) {
    expect(await run({provider:model.provider})).toMatchObject({provider:model.provider,text:"ok"});
    expect(resolver).toHaveBeenCalledWith(model,"s");
    expect(complete).toHaveBeenLastCalledWith(model, {messages:[{role:"user",content:"question",timestamp:expect.any(Number)}]}, {apiKey:"test"});
  }
});
