# Choosing an execution owner

Use `execution.run` in a Fabric program when the lifetime or destination can vary.
The shared guest API calls the existing action registry, so normal provider configuration,
approvals, agent limits and auditing still apply. No Supervisor connection is made by a local route.

| Request | Owner | Action |
| --- | --- | --- |
| `{prompt}` | `omp` | `agents.spawn` with the OMP runner and session residency |
| `{prompt, durable:true}` | `residency` | Same runner with durable residency |
| `{prompt, stepId, machine}` | `supervisor` | `supervisor.start` on a configured hub target |
| `{prompt, stepId, after}` | `supervisor` | Schedule a step after the previous job terminates |

A step ID, machine, dependency, maxCost or maxTime selects the hub. Use a stable project-unique
step ID for every hub request. Set `provider` to an owner to pin it. Contradictory requirements
fail before dispatch. There is no automatic retry through a different owner.

```ts
const job = await execution.run({ prompt: "Review the migration", durable: true });
return { owner: job.owner, id: job.id };
```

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
| One-time reminder | [OMP 19.6.1 /schedule](https://github.com/can1357/oh-my-pi/blob/d9940e83517ac507405e37492231ea2090d0ecff/packages/coding-agent/src/session/scheduled-prompts.ts#L96-L100) persists prompts across restarts, but headless resumes do not fire timers. I found no equivalent scheduler in the pinned 19.2.1 source. | Prefer the native command for reminders in an interactive session. Use Supervisor for unattended recurring work or dependencies. |
| Remote jobs and cron | Neither inspected built-in registry lists remote or cron. Extensions or other builds can add them. | Supervisor checks tool ownership at session startup. Use its cron interface for recurring jobs. |
| Safe retry of remote submissions | No equivalent keyed hub launch contract found in the native task API | The fork verifies the specific run or schedule operation through MCP before submitting. |

The native registrations are in `src/tools/index.ts` (19.2.1) and
[`src/tools/registry.ts`](https://github.com/can1357/oh-my-pi/blob/d9940e83517ac507405e37492231ea2090d0ecff/packages/coding-agent/src/tools/registry.ts#L657-L658)
(19.6.1). See [Supervisor setup](supervisor.md) for hub configuration.
