# Supervisor steps

The `supervisor` provider runs durable steps as jobs on an
[omp-supervisor](https://github.com/Xytronix/omp-supervisor) hub and keeps a
step ledger in the project mesh. The hub owns execution: SSH machines, agent
backends, follow-up schedules, deadlines, cost limits and recovery after the
hub restarts. Fabric records what it asked for and which job answers it. This
is design B in [Durable steps](durable-steps-proposal.md).

The provider is off by default. It needs `supervisor.enabled`, the mesh
(`mesh.enabled`), and a hub that supports `idempotency_key` on `run` and
`schedule`.

## Connection

Fabric reaches the hub the same way the omp-supervisor plugin does, so a
machine already set up for the plugin needs no Fabric-specific settings.

| Value | Source, first match wins |
| --- | --- |
| Hub URL | `SUPERVISOR_URL`, the `url` field in `~/.omp/agent/supervisor-connection.json`, `http://127.0.0.1:$SUPERVISOR_PORT` (default port 18200) |
| Hub token | `SUPERVISOR_TOKEN`, the connection file `token`, then the local registry token file (only for the local default hub) |
| MCP URL | `SUPERVISOR_MCP_URL`, then `<hub URL>/mcp` |
| Caller token | `SUPERVISOR_CALLER_TOKEN`, the connection file `caller_token` |

The bearer token is sent only when the MCP URL has the hub URL's origin.

## Actions

- `supervisor.start({ stepId, prompt, ... })` starts a step.
  - Optional fields: `machine`, `model`, `thinking`, `cwd`, `maxTime`,
    `title`, `tools` and `maxCost`.
  - With `after: "<stepId>"` the step becomes a Supervisor schedule that runs
    when the other step's job ends. It inherits that job's machine, tools and
    cost limit.
- `supervisor.status({ stepId })` asks the hub about the step and records the
  answer. It never launches anything.
- `supervisor.result({ stepId, maxChars? })` reads the job's report. A
  finished job settles the step.
- `supervisor.cancel({ stepId })` cancels the running job, or the schedule
  before it fires.
- `supervisor.list({ state?, limit? })` reads the ledger without contacting
  the hub.

## Ledger and idempotency

Each step is the mesh key `supervisor/steps/<stepId>`. Its state is one of the
following:

| State | Meaning |
| --- | --- |
| `pending` | Recorded; the hub has not confirmed the launch |
| `launched` | The hub returned a job (or a schedule that has not fired yet) |
| `settled` | The job ended (`done`, `error` or `canceled`) |
| `failed` | The hub refused the launch, or the schedule was canceled |
| `indeterminate` | The hub restarted mid-launch; a job may or may not exist |

`start` works in three steps:

1. It CAS-creates the row as `pending` with the exact request.
2. It calls the hub with `idempotency_key: fabric/<mesh namespace>/<stepId>`.
3. It CAS-records the returned id.

If Fabric crashes or loses the answer between steps 1 and 3, calling `start`
again with the same `stepId` and request resends the stored request. The hub
returns the original job and launches nothing new.

Other behaviour:

- A different request under an existing `stepId` is refused.
- A `failed` step is retried, because the hub released its key.
- An `indeterminate` step is never retried. Inspect the hub's jobs, then use a
  new `stepId`.
- The mesh namespace is derived from the mesh root, so two projects that share
  a hub and an anonymous caller scope cannot collide.

Every state change also publishes an event on the mesh topic
`fabric.supervisor`.

## Completion callbacks

Set `supervisor.callbackTarget` to have the hub notify you when a step's job
ends. The target is either a callback webhook id configured in the hub's
`SUPERVISOR_CALLBACK_WEBHOOKS`, or the exact `agt_` id of a registered session.
Fabric then sends `notify_on_completion` with `parent_agent_id` set to that
target.

Callbacks are delivered at least once and can run out of retries while Fabric
is down. Treat them as a wake-up, and confirm the outcome with
`supervisor.status`.
