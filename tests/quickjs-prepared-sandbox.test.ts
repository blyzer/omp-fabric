import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_FABRIC_CONFIG, normalizeFabricConfig } from "../src/config.js";
import { ActionRegistry } from "../src/core/action-registry.js";
import { FabricExecutionService } from "../src/execution-service.js";
import { type FabricSandboxOptions, hasPreparedSandbox, QuickJsRuntime } from "../src/runtime/quickjs-runtime.js";

const options = { timeoutMs: 10_000, memoryLimitBytes: 256 * 1024 * 1024 };

const run = (code: string, extra: Partial<FabricSandboxOptions> = {}) =>
  new QuickJsRuntime().execute(code, async (ref, args) => ({ ref, args }), { ...options, ...extra });

/** The refill is queued with setImmediate, so it has happened once a later one runs. */
const refilled = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Runs `code` in a context that is known to have been prepared in advance. */
const runPrepared = async (code: string, extra: Partial<FabricSandboxOptions> = {}) => {
  await run("return 0;", { prepareNext: true });
  await refilled();
  expect(hasPreparedSandbox()).toBe(true);
  return run(code, { prepareNext: true, ...extra });
};

describe("prepared QuickJS sandbox", () => {
  it.each<[string, Partial<FabricSandboxOptions>]>([
    ["return Object.keys(payloads);", { payloads: { first: "1", __proto__x: "2" } }],
    ["return omp.note;", { payloads: { note: "text" } }],
    ["return payloads[String('missing')];", { payloads: { first: "1" } }],
    [
      "return [Object.keys(mcp), Object.keys(mcp.files), Object.keys(extensions)];",
      { proxyNames: { extensions: ["deploy"], mcp: { files: ["write", "read"], alpha: [] } } },
    ],
    ["return [budget.total, budget.remaining()];", { tokenBudget: 500 }],
    ["return budget.total === Infinity;", {}],
    ["print('a', 1); return await tools.call({ ref: 'demo.echo', args: { value: 1 } });", {}],
    ["return new TextEncoder().encode('hi').length;", {}],
  ])("gives the same result as a new context: %s", async (code, extra) => {
    const fresh = await run(code, { ...extra, prepareNext: false });
    const prepared = await runPrepared(code, extra);
    expect(prepared).toEqual(fresh);
  });

  it("serves one execution per context", async () => {
    await runPrepared("globalThis.leaked = 1; Object.prototype.dirtied = 1; return 1;", {
      payloads: { secret: "s" },
    });
    await refilled();
    const next = await run(
      "return [typeof globalThis.leaked, ({}).dirtied ?? null, Object.keys(payloads), typeof __fabricBegin, typeof __fabricDeferred];",
      { prepareNext: true },
    );
    expect(next.value).toEqual(["undefined", null, [], "undefined", "undefined"]);
  });

  it("does not reuse a context made under another memory limit", async () => {
    const small = { memoryLimitBytes: 16 * 1024 * 1024 };
    const code = "return new Uint8Array(64 * 1024 * 1024).length;";
    const result = await runPrepared(code, small);
    expect(result.terminationReason).toBe("runtime_error");
    expect(result.error).toContain("memory");
  });

  it("still stops a program in a prepared context at its deadline", async () => {
    const result = await runPrepared("while (true) {}", { timeoutMs: 200 });
    expect(result.terminationReason).toBe("timed_out");
  });

  it("is left alone by an execution that does not ask for it", async () => {
    await run("return 0;", { prepareNext: true });
    await refilled();
    await run("return 1;", { memoryLimitBytes: 16 * 1024 * 1024 });
    await refilled();
    expect(hasPreparedSandbox()).toBe(true);
  });

  it("is dropped, and not replaced, when turned off", async () => {
    await run("return 0;", { prepareNext: true });
    await refilled();
    await run("return 1;", { prepareNext: false });
    await refilled();
    expect(hasPreparedSandbox()).toBe(false);
  });

  it.each([true, false])("follows executor.prepareSandbox = %s through the execution service", async (on) => {
    await run("return 0;", { prepareNext: false });
    const config = structuredClone(DEFAULT_FABRIC_CONFIG);
    config.executor.prepareSandbox = on;
    const result = await new FabricExecutionService(new ActionRegistry(), config).execute({
      code: "return 1;",
      signal: undefined,
      parentToolCallId: "prepared-sandbox",
      context: { cwd: process.cwd(), hasUI: false } as ExtensionContext,
      onPartial() {},
    });
    await refilled();
    expect(result.success).toBe(true);
    expect(hasPreparedSandbox()).toBe(on);
  });

  it.each([false, true])("frees the sandbox when the values do not fit in memory (prepareNext: %s)", async (prepareNext) => {
    // A context that cannot be freed aborts inside the WebAssembly module, which says so on stderr.
    vi.resetModules();
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fresh = await import("../src/runtime/quickjs-runtime.js");
      const result = await new fresh.QuickJsRuntime().execute("return 1;", async () => null, {
        timeoutMs: 10_000,
        memoryLimitBytes: 8 * 1024 * 1024,
        payloads: { large: "x".repeat(8_000_000) },
        prepareNext,
      });
      await refilled();
      expect(result.error).toContain("memory");
      expect(printed.mock.calls.flat().join("\n")).not.toContain("Aborted");
    } finally {
      printed.mockRestore();
    }
  });

  it("is not made when turned off before it was ready", async () => {
    await run("return 0;", { prepareNext: false });
    await run("return 0;", { prepareNext: true });
    await run("return 1;", { prepareNext: false });
    await refilled();
    expect(hasPreparedSandbox()).toBe(false);
  });

  it.each([false, true])("starts with more names than one call takes arguments (prepareNext: %s)", async (prepareNext) => {
    const names = Array.from({ length: 70_000 }, (_, index) => `tool${index}`);
    const servers = Object.fromEntries(names.map((name) => [name, []]));
    const result = await run("return 1;", { proxyNames: { extensions: names, mcp: servers }, prepareNext });
    expect(result.error).toBeUndefined();
    expect(result.value).toBe(1);
  });

  it("is on unless the configuration turns it off", () => {
    expect(DEFAULT_FABRIC_CONFIG.executor.prepareSandbox).toBe(true);
    expect(normalizeFabricConfig({ executor: { prepareSandbox: false } }).executor.prepareSandbox).toBe(false);
  });
});
