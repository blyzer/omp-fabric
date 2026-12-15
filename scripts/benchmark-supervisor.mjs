#!/usr/bin/env bun
// Run with bun scripts/benchmark-supervisor.mjs on an idle host.
// Compare the same guest setup with and without the five local aliases.
// OMP state is simulated. No model, mesh or hub traffic is generated.
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { GUEST_SETUP } from "../src/runtime/quickjs-runtime.ts";
import { supervise } from "../src/providers/goal-watch.ts";

const vm = await newQuickJSWASMModuleFromVariant(variant);
const baseline = GUEST_SETUP.replace(
  /globalThis\.supervisor = __lazyNamespace\([\s\S]*?\);\n/,
  'globalThis.supervisor = __providerProxy("supervisor");\n',
);
if (baseline === GUEST_SETUP) throw new Error("Update supervisor baseline for current guest setup");

function batch(source) {
  const start = performance.now();
  for (let i = 0; i < 20; i++) {
    const ctx = vm.newContext();
    try {
      const result = ctx.evalCode("var print=()=>{},payloads={},__fabricProxyNames={};" + source);
      ctx.unwrapResult(result).dispose();
    } finally {
      ctx.dispose();
    }
  }
  return (performance.now() - start) / 20;
}

const samples = [[], []];
for (let round = 0; round < 22; round++) {
  for (const index of [round % 2, 1 - (round % 2)]) {
    const elapsed = batch(index ? GUEST_SETUP : baseline);
    if (round >= 2) samples[index].push(elapsed);
  }
}
const median = values => {
  values.sort((a, b) => a - b);
  return (values[9] + values[10]) / 2;
};
console.log("Median QuickJS context + setup ms", {
  baseline: median(samples[0]),
  current: median(samples[1]),
  addedBytes: Buffer.byteLength(GUEST_SETUP) - Buffer.byteLength(baseline),
});

const host = {
  sessionManager: { getSessionId: () => "s" },
  isIdle: () => true,
  sessionModes: {
    getState: () => ({ goal: { status: "active", objective: "goal" } }),
    set: () => { throw new Error("Unexpected mode change"); },
  },
};
const provider = { actorManager: { list: () => [] } };
const context = { extensionContext: host };
const watch = await supervise(provider, { action: "watch", goal: "goal" }, context);
const input = { action: "inspect", id: watch.id };
for (let i = 0; i < 1000; i++) await supervise(provider, input, context);
const start = performance.now();
for (let i = 0; i < 50000; i++) await supervise(provider, input, context);
console.log("Mean native inspect microseconds with mock OMP state", (performance.now() - start) / 50);
