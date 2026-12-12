import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const GUEST_STATE_PENDING = 0;
export const GUEST_STATE_ERR = 2;
export const GUEST_KIND_UNDEFINED = 0;
export const GUEST_KIND_JSON = 1;
export const GUEST_SETTLE_UNDEFINED = 0;
export const GUEST_SETTLE_JSON = 1;
export const GUEST_SETTLE_REJECT = 2;
export const GUEST_SETTLE_REJECT_BASH = 3;

interface FabricGuestBridge {
  shouldInterrupt(session: number): boolean;
  hostCall(session: number, promiseId: number, ref: string, argsJson: string): void;
  hostSync(session: number, operation: string, args: string): string;
  hostPrint(session: number, line: string): void;
}

interface FabricGuestExports {
  memory: WebAssembly.Memory;
  fg_alloc(len: number): number;
  fg_dealloc(ptr: number, len: number): void;
  fg_session_new(memoryLimit: number): number;
  fg_session_free(id: number): void;
  fg_set_json(id: number, namePtr: number, nameLen: number, jsonPtr: number, jsonLen: number): number;
  fg_set_f64(id: number, namePtr: number, nameLen: number, value: number): number;
  fg_install_gate(id: number): number;
  fg_reject_gate(id: number, ptr: number, len: number): void;
  fg_eval(id: number, ptr: number, len: number, filePtr: number, fileLen: number): number;
  fg_poll(id: number): number;
  fg_result_kind(id: number): number;
  fg_result_ptr(id: number): number;
  fg_result_len(id: number): number;
  fg_settle_host(
    id: number,
    promiseId: number,
    kind: number,
    ptr: number,
    len: number,
    extraPtr: number,
    extraLen: number,
  ): number;
}

export interface FabricGuestModule {
  sessionNew(memoryLimit: number): number;
  sessionFree(id: number): void;
  bind(id: number, bridge: FabricGuestBridge): void;
  unbind(id: number): void;
  setJson(id: number, name: string, json: string): number;
  setF64(id: number, name: string, value: number): number;
  installGate(id: number): number;
  rejectGate(id: number, message: string): void;
  eval(id: number, code: string, filename: string): number;
  poll(id: number): number;
  settle(
    id: number,
    promiseId: number,
    kind: number,
    payload: string,
    extra?: string,
  ): void;
  readResult(id: number): { kind: number; text: string };
}

const bridges = new Map<number, FabricGuestBridge>();

const readBytes = (memory: WebAssembly.Memory, ptr: number, len: number): string => {
  if (ptr === 0 || len <= 0) return "";
  return decoder.decode(new Uint8Array(memory.buffer, ptr, len));
};

const withBytes = <T>(
  wasm: FabricGuestExports,
  text: string,
  use: (ptr: number, len: number) => T,
): T => {
  const bytes = encoder.encode(text);
  const ptr = wasm.fg_alloc(bytes.length);
  if (ptr === 0) throw new Error("Fabric guest could not allocate WASM memory");
  new Uint8Array(wasm.memory.buffer).set(bytes, ptr);
  try {
    return use(ptr, bytes.length);
  } finally {
    wasm.fg_dealloc(ptr, bytes.length);
  }
};

const withPair = <T>(
  wasm: FabricGuestExports,
  first: string,
  second: string,
  use: (aPtr: number, aLen: number, bPtr: number, bLen: number) => T,
): T =>
  withBytes(wasm, first, (aPtr, aLen) =>
    withBytes(wasm, second, (bPtr, bLen) => use(aPtr, aLen, bPtr, bLen)),
  );

let modulePromise: Promise<FabricGuestModule> | undefined;

const instantiate = async (): Promise<FabricGuestModule> => {
  const wasmPath = join(dirname(fileURLToPath(import.meta.url)), "fabric-guest.wasm");
  const bytes = await readFile(wasmPath);
  const holder: { wasm?: FabricGuestExports } = {};
  const imports = {
    env: {
      fg_should_interrupt(session: number): number {
        return bridges.get(session)?.shouldInterrupt(session) === true ? 1 : 0;
      },
      fg_host_call(
        session: number,
        promiseId: number,
        refPtr: number,
        refLen: number,
        argsPtr: number,
        argsLen: number,
      ): void {
        const bridge = bridges.get(session);
        const memory = holder.wasm?.memory;
        if (!bridge || !memory) return;
        const ref = readBytes(memory, refPtr, refLen);
        const argsJson = readBytes(memory, argsPtr, argsLen);
        try {
          bridge.hostCall(session, promiseId, ref, argsJson);
        } catch {
          // The host bridge settles the promise itself. A throw here would trap WASM.
        }
      },
      fg_host_sync(
        session: number,
        opPtr: number,
        opLen: number,
        argPtr: number,
        argLen: number,
        outPtr: number,
        outCap: number,
      ): number {
        const bridge = bridges.get(session);
        const memory = holder.wasm?.memory;
        if (!bridge || !memory) return 0;
        const result = encoder.encode(bridge.hostSync(
          session,
          readBytes(memory, opPtr, opLen),
          readBytes(memory, argPtr, argLen),
        ));
        if (result.length > outCap) return -result.length;
        new Uint8Array(memory.buffer).set(result, outPtr);
        return result.length;
      },
      fg_host_print(session: number, ptr: number, len: number): void {
        const bridge = bridges.get(session);
        const memory = holder.wasm?.memory;
        if (!bridge || !memory) return;
        bridge.hostPrint(session, readBytes(memory, ptr, len));
      },
      fg_host_now_us(): number {
        return Date.now() * 1000;
      },
    },
  };
  const instantiated = await WebAssembly.instantiate(bytes, imports);
  const wasm = instantiated.instance.exports as unknown as FabricGuestExports;
  holder.wasm = wasm;
  return {
    sessionNew: (memoryLimit) => wasm.fg_session_new(memoryLimit),
    sessionFree: (id) => wasm.fg_session_free(id),
    bind: (id, bridge) => {
      bridges.set(id, bridge);
    },
    unbind: (id) => {
      bridges.delete(id);
    },
    setJson: (id, name, json) =>
      withPair(wasm, name, json, (namePtr, nameLen, jsonPtr, jsonLen) =>
        wasm.fg_set_json(id, namePtr, nameLen, jsonPtr, jsonLen),
      ),
    setF64: (id, name, value) =>
      withBytes(wasm, name, (namePtr, nameLen) => wasm.fg_set_f64(id, namePtr, nameLen, value)),
    installGate: (id) => wasm.fg_install_gate(id),
    rejectGate: (id, message) =>
      withBytes(wasm, message, (ptr, len) => wasm.fg_reject_gate(id, ptr, len)),
    eval: (id, code, filename) =>
      withPair(wasm, code, filename, (ptr, len, filePtr, fileLen) =>
        wasm.fg_eval(id, ptr, len, filePtr, fileLen),
      ),
    poll: (id) => wasm.fg_poll(id),
    settle: (id, promiseId, kind, payload, extra = "") =>
      withPair(wasm, payload, extra, (ptr, len, extraPtr, extraLen) => {
        wasm.fg_settle_host(id, promiseId, kind, ptr, len, extraPtr, extraLen);
      }),
    readResult: (id) => ({
      kind: wasm.fg_result_kind(id),
      text: readBytes(wasm.memory, wasm.fg_result_ptr(id), wasm.fg_result_len(id)),
    }),
  };
};

export const loadFabricGuest = (): Promise<FabricGuestModule> => {
  modulePromise ??= instantiate();
  return modulePromise;
};
