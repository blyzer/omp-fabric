# Choosing an execution owner

Use `execution.run` in a Fabric program when the lifetime or destination can vary.
The shared guest API calls the existing action registry, so normal provider configuration,
approvals, agent limits and auditing still apply. No Supervisor connection is made by a local route.

| Request | Owner | Action |
| --- | --- | --- |
| `{prompt}` | `omp` | `agents.spawn` with the OMP runner and session residency |
| `{prompt, durable:true}` | `residency` | Same runner with durable residency |
| `{prompt, stepId, machine}` | `supervisor` | `supervisor.start` on a configured hub target |
| `{prompt, stepId, timeoutMs}` | `omp` | Claim a local launch key and apply a runtime limit |
| `{prompt, stepId, after}` | `omp` | Wait for local success before dispatch |
| `{prompt, durable:true, after}` | `residency` | Queue behind a resident prerequisite in the same root |
| `{prompt, stepId, after, provider:"supervisor"}` | `supervisor` | Schedule a hub job after the previous job terminates |

Only `machine` and `maxCost` automatically select the hub. When migrating, pin
`provider: "supervisor"` when continuing a hub workflow that previously relied on
`stepId`, `maxTime` or `after` alone to select it. Existing hub receipts still use their original owner.
Use a project-unique step ID for each keyed submission and keep its owner fixed.
There is no fallback after dispatch.

## Local chains

```ts
const review = await execution.run({
  stepId: "migration-review-v1", prompt: "Review the migration", durable: true, timeoutMs: 300000
});
const tests = await execution.run({
  stepId: "migration-tests-v1", after: review.id, durable: true, recoveryRetries: 3,
  prompt: "Run the migration tests", maxTime: "10m"
});
return { owner: tests.owner, id: tests.id };
```

- Use either `timeoutMs` or an integer `maxTime` with ms, s, m or h. Limits range from one second to 24 hours and apply to the launched job. The enclosing Fabric call has its own deadline.
- Local `after` accepts an agent ID or the name of a local step. When both jobs use durable residency in the same root, the resident host saves the child request in a private pending file and returns a queued handle. You can close the client or cancel the queued child through its handle. Only a successful parent releases the child.
- When either job uses session residency, the call stays open until the prerequisite succeeds. Cancelling that wait leaves the child unclaimed.
- If the host exits, reconnect to the same persisted OMP session and project to recover waiting jobs. Fabric installs no boot service. For a prerequisite without a live manager, `recoveryRetries` controls status rechecks (0 to 6, default 3). Delays start at 250 ms and double. An unresolved parent blocks the child. Fabric never repeats an uncertain dispatch. Inspect the original run if its outcome is indeterminate.
- A local `stepId` requires mesh storage. Reserve 32-character lowercase hex IDs for agents. Fabric reserves `execution/steps/<stepId>` with a version check immediately before launch. A confirmed retry with the same request returns the original agent ID. A changed request fails. A concurrent caller can see a reservation before confirmation. After a lost acknowledgement, replaying the same request confirms the reserved ID if the owner recognizes it. Otherwise the reservation remains in place. Inspect the existing runs before considering a fresh key. Local reservations prevent blind relaunch and do not guarantee exactly-once execution.
- Session handles require the original manager. Durable handles use the existing resident host. Cleaning up the agent makes its receipt unavailable. The launch ledger stores only a format version, request hash, owner, state and agent ID.

## Requiring successful steps across owners

Use `requires` inside an existing workflow or pipeline stage when work depends on
one or more receipts. For example, given a resident review and a Supervisor build
saved by earlier stages, run the final check locally.

```ts
const verify = await execution.run({
  prompt: "Verify the release artifacts",
  stepId: "verify-release-v1",
  requires: [reviewReceipt, buildReceipt]
});
return { owner: verify.owner, id: verify.id };
```

Pass a single handle, a saved `{owner, id}` receipt, or a nonempty array of either.
Fabric validates the receipts, checks each distinct owner and ID in order, and
stops at the first unsuccessful check. Local jobs must be `completed`. Supervisor
steps must be `settled` with job status `done`. An unavailable owner, mismatched
response or pending job blocks submission. Retry the call after completion.

The check runs once per submission, including keyed replays. To inspect an
already launched job without rechecking its prerequisites, use `execution.resume`.
Only the child request determines routing and the launch key fingerprint.
Parent outputs and receipts stay out of the child request. Each check uses the
existing status action and its normal permissions and call budget. Calls without
`requires` make no additional status requests.

Use `after` to wait or schedule within a supported owner. If you combine both
options, Fabric checks `requires` before handing off to `after`. A pending
cross-owner check creates no queued work or background watcher.

## Completion notifications

Read the `fabric.execution` mesh topic for best-effort `execution.terminal` events.
Each carries `{version: 1, owner, id, status}`. The ID is an agent ID for keyed local
jobs and queued resident jobs, or a step ID for Supervisor. Status is `completed`,
`failed`, `stopped` or `timed_out`. Supervisor publishes when Fabric observes a terminal
step transition. There is no background hub poller. Check the owner's status when
reconnecting or when an event is missing.

## Receipts

Save the returned receipt in project state to reuse it across calls. For example, given a receipt:

```ts
const job = execution.resume(receipt);
return await job.status();
```

The handle's `cancel()` calls agents.stop or supervisor.cancel. Its `result()` waits for local
agents and reads the current Supervisor report for hub steps. Check the step outcome before using
that report. Results keep their provider-specific shapes. Resuming a receipt selects its existing
owner in the same project and hub configuration. It cannot resurrect a stopped session agent or
resume the QuickJS program itself. Keep the hub URL and caller stable for the step's lifetime.

## OMP comparison

Checked Fabric's pinned @oh-my-pi/pi-coding-agent 19.2.1 and
[OMP 19.6.1 at d9940e8](https://github.com/can1357/oh-my-pi/tree/d9940e83517ac507405e37492231ea2090d0ecff/packages/coding-agent/src).

| Need | OMP | Fabric / Supervisor |
| --- | --- | --- |
| Background agent and waiting | Both versions register task and wait and support async jobs | Fabric exposes the OMP runner through agents.spawn and agents.wait. The guest does not directly register omp.task. |
| Work beyond TUI shutdown | Async job management has process-shutdown handling | Request durable residency for a detached local owner. |
| SSH | Both versions contain SSH support | A configured Supervisor target adds persistent job IDs and hub lifecycle operations. |
| One-time reminder | [OMP 19.6.1 /schedule](https://github.com/can1357/oh-my-pi/blob/d9940e83517ac507405e37492231ea2090d0ecff/packages/coding-agent/src/session/scheduled-prompts.ts#L96-L100) persists prompts across restarts, but headless resumes do not fire timers. I found no equivalent scheduler in the pinned 19.2.1 source. | Prefer the native command for reminders in an interactive session. Use Supervisor for unattended recurring work or scheduled dependencies. |
| Remote jobs and cron | Neither inspected built-in registry lists remote or cron. Extensions or other builds can add them. | Supervisor checks tool ownership at session startup. Use its cron interface for recurring jobs. |
| Safe retry of remote submissions | No equivalent keyed hub launch contract found in the native task API | The fork verifies the specific run or schedule operation through MCP before submitting. |

The native registrations are in `src/tools/index.ts` (19.2.1) and
[`src/tools/registry.ts`](https://github.com/can1357/oh-my-pi/blob/d9940e83517ac507405e37492231ea2090d0ecff/packages/coding-agent/src/tools/registry.ts#L657-L658)
(19.6.1). See [Supervisor setup](supervisor.md) for hub configuration.
