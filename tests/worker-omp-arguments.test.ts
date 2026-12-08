import { describe, expect, it } from "vitest";
import { ompToolArguments } from "../src/worker/options.js";

describe("child OMP tool flags", () => {
  it("passes a non-empty allowlist through", () => {
    expect(ompToolArguments(["read", "fabric_exec"], "/fabric/index.js")).toEqual(["--tools", "read,fabric_exec"]);
    expect(ompToolArguments(["read"])).toEqual(["--tools", "read"]);
  });

  it("never pairs --no-tools with the Fabric extension, which OMP refuses", () => {
    expect(ompToolArguments([], "/fabric/index.js")).toEqual(["--tools", "fabric_exec"]);
    expect(ompToolArguments([])).toEqual(["--no-tools"]);
  });
});
