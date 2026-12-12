import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const WASM_PAGE_BYTES = 65_536;
const WASM32_MAX_PAGES = 65_536;

/** Page cap for one execution. The engine image is a floor so a 1-byte limit can still boot. */
export const guestMemoryPages = (
  memoryLimitBytes: number,
  initialPages: number,
): { initial: number; maximum: number } => {
  const requested = Math.min(
    WASM32_MAX_PAGES,
    Math.max(1, Math.ceil(memoryLimitBytes / WASM_PAGE_BYTES)),
  );
  const maximum = Math.min(WASM32_MAX_PAGES, Math.max(initialPages, requested));
  return { initial: initialPages, maximum };
};

const memoryImportInitialPages = (bytes: Uint8Array): number => {
  let pos = 8;
  const leb = (): number => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = bytes[pos];
      if (byte === undefined) throw new Error("Fabric guest wasm memory import is truncated");
      pos += 1;
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
    }
  };
  const skipName = (): void => {
    const length = leb();
    pos += length;
  };
  while (pos < bytes.length) {
    const id = bytes[pos];
    pos += 1;
    const size = leb();
    const end = pos + size;
    if (id === 2) {
      const count = leb();
      for (let index = 0; index < count; index += 1) {
        skipName();
        skipName();
        const kind = bytes[pos];
        pos += 1;
        if (kind === 2) {
          const flags = bytes[pos] ?? 0;
          pos += 1;
          const initial = leb();
          if ((flags & 1) !== 0) leb();
          return initial;
        }
        if (kind === 0) {
          leb();
        } else if (kind === 1) {
          const flags = bytes[pos] ?? 0;
          pos += 1;
          leb();
          if ((flags & 1) !== 0) leb();
          pos += 1;
        } else if (kind === 3) {
          pos += 2;
        } else {
          throw new Error("Fabric guest wasm has an unexpected import");
        }
      }
    }
    pos = end;
  }
  throw new Error("Fabric guest wasm does not import linear memory");
};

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

let compiledGuest: Promise<{ module: WebAssembly.Module; initialPages: number }> | undefined;

const compiledModule = async (): Promise<{ module: WebAssembly.Module; initialPages: number }> => {
  compiledGuest ??= (async () => {
    const wasmPath = join(dirname(fileURLToPath(import.meta.url)), "fabric-guest.wasm");
    const bytes = new Uint8Array(await readFile(wasmPath));
    return {
      module: await WebAssembly.compile(bytes),
      initialPages: memoryImportInitialPages(bytes),
    };
  })();
  return compiledGuest;
};

const instantiate = async (memoryLimitBytes: number): Promise<FabricGuestModule> => {
  const { module, initialPages } = await compiledModule();
  const pages = guestMemoryPages(memoryLimitBytes, initialPages);
  const memory = new WebAssembly.Memory(pages);
  const bridges = new Map<number, FabricGuestBridge>();
  const imports = {
    env: {
      memory,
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
        if (!bridge) return;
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
        if (!bridge) return 0;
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
        if (!bridge) return;
        bridge.hostPrint(session, readBytes(memory, ptr, len));
      },
      fg_host_now_us(): number {
        return Date.now() * 1000;
      },
    },
  };
  const instance = await WebAssembly.instantiate(module, imports);
  const wasm = Object.assign({ memory }, instance.exports) as unknown as FabricGuestExports;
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

/** A fresh instance so a finished execution releases its linear memory. */
export const openFabricGuest = (memoryLimitBytes: number): Promise<FabricGuestModule> =>
  instantiate(memoryLimitBytes);
