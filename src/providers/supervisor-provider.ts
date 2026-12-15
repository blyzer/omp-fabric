import { Type } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-typebox";
import { validateJsonSchemaValue } from "@oh-my-pi/pi-ai/utils/schema";
import type {
  FabricActionDescriptor,
  FabricInvocationContext,
  FabricProvider,
  FabricProviderListRequest,
} from "../protocol.js";
import type { SupervisorStartInput, SupervisorStepState, SupervisorSteps } from "../supervisor/steps.js";
import { actionArgNormalizer } from "./arg-normalization.js";

// Fabric provider for durable steps on an omp-supervisor hub. Execution,
// SSH machines, schedules and restart recovery belong to the hub; this
// provider keeps the step ledger in the mesh and makes launches idempotent.
// Off by default: it needs a reachable hub (supervisor.enabled) and the mesh.

const STEP_ID = Type.String({
  pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$",
  description: "Caller-chosen id, unique per step in this project; reusing it with the same request resumes the step",
});

const startSchema = Type.Object({
  stepId: STEP_ID,
  prompt: Type.String({ minLength: 1, maxLength: 64 * 1024, description: "Task for the Supervisor job" }),
  after: Type.Optional(Type.String({
    pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$",
    description: "Run after this earlier step's job ends (a Supervisor schedule); inherits its machine, tools and maxCost",
  })),
  steerable: Type.Optional(Type.Boolean({ description: "Use an OMP RPC worker for steering and eligible session-preserving quota recovery" })),
  machine: Type.Optional(Type.String({ maxLength: 256, description: "Supervisor machine id (see the hub's machines); omitted uses its default" })),
  model: Type.Optional(Type.String({ maxLength: 256 })),
  thinking: Type.Optional(Type.String({ maxLength: 32 })),
  cwd: Type.Optional(Type.String({ maxLength: 4096, description: "Working directory on the destination machine" })),
  maxTime: Type.Optional(Type.String({ maxLength: 16, description: "Job deadline such as 30m or 2h" })),
  title: Type.Optional(Type.String({ maxLength: 256 })),
  tools: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 64 })),
  maxCost: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "USD budget for the job" })),
}, { additionalProperties: false });

const stepSchema = Type.Object({ stepId: STEP_ID }, { additionalProperties: false });

const resultSchema = Type.Object({
  stepId: STEP_ID,
  maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 8000 })),
}, { additionalProperties: false });

const STATES: SupervisorStepState[] = ["pending", "launched", "settled", "failed", "indeterminate"];

const peer = {
  kind: Type.Union([Type.Literal("agent"), Type.Literal("webhook")]),
  id: Type.String({ minLength: 1 }),
};
const askSchema = Type.Object({ ...peer, prompt: Type.String({ minLength: 1 }) }, { additionalProperties: false });
const answerSchema = Type.Object({ ...peer, requestId: Type.String({ minLength: 1 }) }, { additionalProperties: false });

const listSchema = Type.Object({
  state: Type.Optional(Type.Union(STATES.map((state) => Type.Literal(state)))),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
}, { additionalProperties: false });

const jsonSchema = (schema: { toJsonSchema(): unknown }): Record<string, unknown> =>
  schema.toJsonSchema() as Record<string, unknown>;

const descriptors: FabricActionDescriptor[] = [
  {
    name: "start",
    description:
      "Start a durable step as an omp-supervisor job (or, with after, a follow-up that runs when another step's job ends). The step is recorded in the mesh before the hub is called and launched with an idempotency key, so calling start again with the same stepId and request after a crash or lost answer returns the original job instead of launching a second one.",
    inputSchema: jsonSchema(startSchema),
    risk: "agent",
  },
  {
    name: "status",
    description:
      "Refresh one step from the Supervisor hub (job status, or the schedule and the job it fired) and return its ledger record. Never launches anything.",
    inputSchema: jsonSchema(stepSchema),
    risk: "network",
  },
  {
    name: "result",
    description: "Read a step's Supervisor job report; a finished job settles the step",
    inputSchema: jsonSchema(resultSchema),
    risk: "network",
  },
  {
    name: "cancel",
    description: "Cancel a step's running job, or its schedule before it fires",
    inputSchema: jsonSchema(stepSchema),
    risk: "agent",
  },
  {
    name: "list",
    description: "List step ledger records from the mesh, optionally by state. Local read; does not contact the hub.",
    inputSchema: jsonSchema(listSchema),
    risk: "read",
  },
  { name: "ask", description: "Ask an opted-in registered agent or configured Grok webhook.", inputSchema: jsonSchema(askSchema), risk: "agent" },
  { name: "answer", description: "Read one retained consultation by request ID.", inputSchema: jsonSchema(answerSchema), risk: "network" },
];

const schemasByAction: Record<string, { toJsonSchema(): unknown }> = {
  start: startSchema,
  status: stepSchema,
  result: resultSchema,
  cancel: stepSchema,
  list: listSchema, ask: askSchema, answer: answerSchema,
};

const checked = <T>(action: string, args: Record<string, unknown>): T => {
  const schema = schemasByAction[action];
  if (!schema) throw new Error(`Unknown supervisor action: ${action}`);
  const validation = validateJsonSchemaValue(schema.toJsonSchema(), args);
  if (!validation.success) {
    const message = validation.issues.slice(0, 5).map((issue) => issue.message).join("; ");
    throw new Error(`Invalid supervisor.${action} arguments: ${message}`);
  }
  return args as T;
};

const normalizeSupervisorArgs = actionArgNormalizer(() => descriptors);

export class SupervisorProvider implements FabricProvider {
  readonly name = "supervisor";
  readonly description =
    "Durable steps on an omp-supervisor hub (SSH machines, follow-ups, restart recovery) with an idempotent step ledger in the mesh";

  constructor(readonly steps: SupervisorSteps) {}

  async list(
    request: FabricProviderListRequest,
    _context: FabricInvocationContext,
  ): Promise<FabricActionDescriptor[]> {
    const query = request.query?.toLowerCase();
    return query
      ? descriptors.filter((descriptor) =>
          `${descriptor.name} ${descriptor.description}`.toLowerCase().includes(query),
        )
      : descriptors;
  }

  async describe(
    actionName: string,
    _context: FabricInvocationContext,
  ): Promise<FabricActionDescriptor | undefined> {
    return descriptors.find((descriptor) => descriptor.name === actionName);
  }

  prepareArguments(actionName: string, args: Record<string, unknown>): Record<string, unknown> {
    return normalizeSupervisorArgs(actionName, args);
  }

  async invoke(
    actionName: string,
    args: Record<string, unknown>,
    context: FabricInvocationContext,
  ): Promise<unknown> {
    switch (actionName) {
      case "ask":
      case "answer":
        return this.steps.consult(checked(actionName, args), context.signal);
      case "start": {
        const input = checked<SupervisorStartInput>("start", args);
        const step = await this.steps.start(input, context.signal);
        context.activity?.({
          type: "progress",
          message: `Supervisor step ${step.stepId}: ${step.state}${step.jobId ? ` (${step.jobId})` : ""}`,
        });
        return step;
      }
      case "status":
        return this.steps.refresh(checked<{ stepId: string }>("status", args).stepId, context.signal);
      case "result": {
        const input = checked<{ stepId: string; maxChars?: number }>("result", args);
        return this.steps.result(input.stepId, input.maxChars, context.signal);
      }
      case "cancel":
        return this.steps.cancel(checked<{ stepId: string }>("cancel", args).stepId, context.signal);
      case "list": {
        const input = checked<{ state?: SupervisorStepState; limit?: number }>("list", args);
        return { steps: this.steps.list(input.limit ?? 100, input.state) };
      }
      default:
        throw new Error(`Unknown supervisor action: ${actionName}`);
    }
  }
}
