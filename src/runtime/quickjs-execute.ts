import { runAbortable, settleWithin } from "../async-settlement.js";
import { ompBashExitMetadata } from "../core/omp-bash-error.js";
import {
  GUEST_KIND_JSON,
  GUEST_KIND_UNDEFINED,
  GUEST_SETTLE_JSON,
  GUEST_SETTLE_REJECT,
  GUEST_SETTLE_REJECT_BASH,
  GUEST_SETTLE_UNDEFINED,
  GUEST_STATE_ERR,
  GUEST_STATE_PENDING,
  openFabricGuest,
} from "./fabric-guest-host.js";
import { createGuestStackMap, remapGuestErrorText } from "./guest-stack-map.js";
import { fabricSyncCall } from "./guest-host-sync.js";
import { GUEST_WEB_GLOBALS_SOURCE } from "./guest-web-globals.js";
import type { FabricHostCall, FabricSandboxOptions, FabricSandboxResult } from "./quickjs-runtime.js";
import { OMP_GUEST_ENTRYPOINT, transpileFabricCodeWithSourceMap } from "./type-checker.js";

const HOST_TASK_SETTLE_GRACE_MS = 250;
// Guest setup is host bootstrap, not the caller's program. A 100ms actor
// predicate cannot afford to parse it on a cold Windows runner.
const SETUP_BUDGET_MS = 5_000;

const parseHostArgs = (argsJson: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(argsJson) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-object host arguments are the same empty record the previous bridge used.
  }
  return {};
};

const hostValueJson = (value: unknown): { kind: number; payload: string } => {
  if (value === undefined) return { kind: GUEST_SETTLE_UNDEFINED, payload: "" };
  const payload = JSON.stringify(value);
  if (payload === undefined) return { kind: GUEST_SETTLE_UNDEFINED, payload: "" };
  return { kind: GUEST_SETTLE_JSON, payload };
};

const decodeGuestValue = (kind: number, text: string): unknown => {
  if (kind === GUEST_KIND_UNDEFINED) return undefined;
  if (kind === GUEST_KIND_JSON) return JSON.parse(text) as unknown;
  return text;
};

export const executeQuickJs = async (
  code: string,
  hostCall: FabricHostCall,
  options: FabricSandboxOptions,
  setupSource: string,
): Promise<FabricSandboxResult> => {
  const guest = await openFabricGuest(options.memoryLimitBytes);
  const session = guest.sessionNew(options.memoryLimitBytes);
  if (session === 0) {
    return {
      value: undefined,
      logs: [],
      terminationReason: "runtime_error",
      error: "Fabric guest failed to create a QuickJS runtime",
    };
  }

  const logs: string[] = [];
  const maxLogChars = options.maxLogChars ?? 100_000;
  let logChars = 0;
  let logsTruncated = false;
  const hostTasks = new Set<Promise<void>>();
  const pendingTimers = new Set<NodeJS.Timeout>();
  let closing = false;
  let cancelled = false;
  let timedOut = false;
  let interruptedByDeadline = false;
  let sessionLive = true;
  let bootstrapping = true;
  let executionStartedAt = Date.now();
  let effectiveTimeoutMs = options.timeoutMs;
  let executionDeadlineAt = executionStartedAt + SETUP_BUDGET_MS;
  let timeout: NodeJS.Timeout | undefined;
  let rejectDeadline: ((error: Error) => void) | undefined;
  let abortHandler: (() => void) | undefined;
  let wakeWaiter: (() => void) | undefined;
  let activity: Promise<void> | undefined;
  const hostAbortController = new AbortController();

  const abortHostCalls = (reason: string): void => {
    if (!hostAbortController.signal.aborted) hostAbortController.abort(new Error(reason));
  };
  const timeoutMessage = (): string => `Execution timed out after ${effectiveTimeoutMs}ms`;
  const wake = (): void => {
    const resolve = wakeWaiter;
    wakeWaiter = undefined;
    activity = undefined;
    resolve?.();
  };
  const waitActivity = (): Promise<void> => {
    if (closing) return Promise.resolve();
    activity ??= new Promise((resolve) => {
      wakeWaiter = resolve;
    });
    return activity;
  };
  const settle = (promiseId: number, kind: number, payload: string, extra = ""): void => {
    if (!sessionLive || closing) return;
    guest.settle(session, promiseId, kind, payload, extra);
  };
  const releaseSession = (): void => {
    if (!sessionLive) return;
    sessionLive = false;
    guest.unbind(session);
    guest.sessionFree(session);
  };
  const expireDeadline = (): void => {
    if (closing || cancelled || timedOut) return;
    timedOut = true;
    const message = timeoutMessage();
    abortHostCalls(message);
    if (sessionLive) guest.rejectGate(session, message);
    rejectDeadline?.(new Error(message));
    wake();
  };
  const scheduleDeadline = (): void => {
    if (!rejectDeadline || closing || cancelled || timedOut) return;
    if (timeout) clearTimeout(timeout);
    timeout = setTimeout(expireDeadline, Math.max(0, executionDeadlineAt - Date.now()));
  };
  const extendExecutionTimeout = (ref: string, args: Record<string, unknown>): void => {
    const requestedTimeoutMs = options.minimumTimeoutMsForHostCall?.(ref, args);
    if (typeof requestedTimeoutMs !== "number" || !Number.isFinite(requestedTimeoutMs)) return;
    const requestedDurationMs = Math.max(1, Math.floor(requestedTimeoutMs));
    const nextDeadlineAt = Date.now() + requestedDurationMs;
    if (nextDeadlineAt <= executionDeadlineAt) return;
    effectiveTimeoutMs = nextDeadlineAt - executionStartedAt;
    executionDeadlineAt = nextDeadlineAt;
    scheduleDeadline();
  };

  guest.bind(session, {
    shouldInterrupt() {
      if (closing) return true;
      if (options.signal?.aborted === true) {
        cancelled = true;
        return true;
      }
      if (Date.now() > executionDeadlineAt) {
        interruptedByDeadline = true;
        return true;
      }
      return false;
    },
    hostCall(_session, promiseId, ref, argsJson) {
      const args = parseHostArgs(argsJson);
      extendExecutionTimeout(ref, args);
      if (ref === "fabric.$timer") {
        const ms = Math.max(0, Number(args.ms ?? 0));
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          settle(promiseId, GUEST_SETTLE_UNDEFINED, "");
          wake();
        }, ms);
        timer.unref?.();
        pendingTimers.add(timer);
        return;
      }
      const task = runAbortable(hostAbortController.signal, () =>
        hostCall(ref, args, hostAbortController.signal),
      )
        .then((value) => {
          const encoded = hostValueJson(value);
          settle(promiseId, encoded.kind, encoded.payload);
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          const exit = ref === "omp.bash" ? ompBashExitMetadata(error) : undefined;
          if (exit) settle(promiseId, GUEST_SETTLE_REJECT_BASH, message, JSON.stringify(exit));
          else settle(promiseId, GUEST_SETTLE_REJECT, message);
        })
        .finally(() => wake());
      hostTasks.add(task);
      void task.finally(() => hostTasks.delete(task));
    },
    hostSync(_session, operation, args) {
      return operation === "source" ? GUEST_WEB_GLOBALS_SOURCE : fabricSyncCall(operation, args);
    },
    hostPrint(_session, line) {
      if (logsTruncated) return;
      const remaining = maxLogChars - logChars;
      if (line.length > remaining) {
        if (remaining > 0) logs.push(line.slice(0, remaining));
        logs.push("[OMP Fabric log output truncated]");
        logsTruncated = true;
        return;
      }
      logs.push(line);
      logChars += line.length;
    },
  });

  const failure = (
    text: string,
    remap: { map: ReturnType<typeof createGuestStackMap>; lines: number } | undefined,
  ): FabricSandboxResult => {
    const deadlineExceeded = timedOut || interruptedByDeadline || Date.now() > executionDeadlineAt;
    if (deadlineExceeded) timedOut = true;
    const aborted = cancelled || options.signal?.aborted === true;
    const error = aborted
      ? "Execution cancelled"
      : deadlineExceeded
        ? bootstrapping
          ? "Fabric guest setup timed out"
          : timeoutMessage()
        : remap
          ? remapGuestErrorText(text, remap.map, remap.lines)
          : text;
    abortHostCalls(error);
    return {
      value: undefined,
      logs,
      terminationReason: aborted ? "aborted" : deadlineExceeded ? "timed_out" : "runtime_error",
      error,
    };
  };

  try {
    if (guest.setJson(session, "payloads", JSON.stringify(options.payloads ?? {})) !== 0) {
      return failure(guest.readResult(session).text, undefined);
    }
    if (guest.setJson(session, "__fabricProxyNames", JSON.stringify(options.proxyNames ?? {})) !== 0) {
      return failure(guest.readResult(session).text, undefined);
    }
    guest.setF64(session, "__fabricTokenBudget", options.tokenBudget ?? Number.POSITIVE_INFINITY);

    const setupState = guest.eval(session, setupSource, "omp-fabric-setup.js");
    if (setupState === GUEST_STATE_ERR) return failure(guest.readResult(session).text, undefined);
    if (guest.installGate(session) !== 0) {
      const gate = guest.readResult(session);
      return failure(gate.text || "Fabric guest failed to install the execution gate", undefined);
    }
    bootstrapping = false;
    executionStartedAt = Date.now();
    effectiveTimeoutMs = options.timeoutMs;
    executionDeadlineAt = executionStartedAt + effectiveTimeoutMs;

    const guestBundle = options.transpiledCode === undefined
      ? transpileFabricCodeWithSourceMap(code)
      : { code: options.transpiledCode, sourceMap: options.transpiledSourceMap };
    const guestStackMap = createGuestStackMap(guestBundle.sourceMap);
    const guestLineCount = guestBundle.code.split("\n").length;
    const wrappedCode = `${guestBundle.code}\nPromise.race([${OMP_GUEST_ENTRYPOINT}(), globalThis.__fabricExecutionGate])`;
    let state = guest.eval(session, wrappedCode, "omp-fabric-guest.js");
    if (state === GUEST_STATE_PENDING) state = guest.poll(session);
    const remap = { map: guestStackMap, lines: guestLineCount };

    const readOutcome = (): FabricSandboxResult => {
      const result = guest.readResult(session);
      if (state === GUEST_STATE_ERR) return failure(result.text, remap);
      return {
        value: decodeGuestValue(result.kind, result.text),
        logs,
        terminationReason: "completed",
      };
    };
    if (state !== GUEST_STATE_PENDING) return readOutcome();

    const cancellation = new Promise<never>((_resolve, reject) => {
      abortHandler = () => {
        cancelled = true;
        hostAbortController.abort(options.signal?.reason);
        if (sessionLive) guest.rejectGate(session, "Execution cancelled");
        wake();
        reject(new Error("Execution cancelled"));
      };
      if (options.signal?.aborted) abortHandler();
      else options.signal?.addEventListener("abort", abortHandler, { once: true });
    });
    void cancellation.catch(() => undefined);
    const deadline = new Promise<never>((_resolve, reject) => {
      rejectDeadline = reject;
      scheduleDeadline();
    });
    const settled = (async (): Promise<FabricSandboxResult> => {
      while (state === GUEST_STATE_PENDING) {
        if (closing) throw new Error("closed");
        await waitActivity();
        if (closing || !sessionLive) throw new Error("closed");
        state = guest.poll(session);
      }
      return readOutcome();
    })();
    void settled.catch(() => undefined);
    return await Promise.race([settled, deadline, cancellation]);
  } catch (error) {
    const deadlineExceeded = timedOut || interruptedByDeadline || Date.now() > executionDeadlineAt;
    if (deadlineExceeded) timedOut = true;
    abortHostCalls(error instanceof Error ? error.message : String(error));
    return {
      value: undefined,
      logs,
      terminationReason: cancelled ? "aborted" : deadlineExceeded ? "timed_out" : "runtime_error",
      error: cancelled
        ? "Execution cancelled"
        : deadlineExceeded
          ? bootstrapping
            ? "Fabric guest setup timed out"
            : timeoutMessage()
          : error instanceof Error
            ? error.message
            : String(error),
    };
  } finally {
    closing = true;
    wake();
    if (timeout) clearTimeout(timeout);
    for (const timer of pendingTimers) clearTimeout(timer);
    if (abortHandler) options.signal?.removeEventListener("abort", abortHandler);
    if (hostTasks.size > 0) {
      const settled = await settleWithin(hostTasks, HOST_TASK_SETTLE_GRACE_MS);
      if (!settled) {
        abortHostCalls("Fabric guest execution ended before its host calls settled");
        await settleWithin(hostTasks, HOST_TASK_SETTLE_GRACE_MS);
      }
    }
    await Promise.resolve();
    releaseSession();
  }
};
