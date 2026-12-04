/**
 * What callers send, what they get back, and what a sandbox may report. The runner only runs
 * code and reports what came out; deciding right or wrong is the caller's job.
 */

import { z } from "zod";
import { LIMITS } from "./config.ts";

const Id = z.string().min(1).max(64);
const Code = z.string().min(1).max(LIMITS.codeChars);
const TimeLimit = z.number().positive().max(LIMITS.maxTimeLimitSeconds)
  .default(LIMITS.defaultTimeLimitSeconds);
/** Who the run is for, such as a user id. Only ever written to logs. */
const Label = z.string().max(100).optional();

const uniqueIds = (items: { id: string }[]) =>
  new Set(items.map((item) => item.id)).size === items.length;

/** JSON numbers are doubles: an integer past 2^53 arrives changed, so it has to come as a string. */
function hasUnsafeInteger(value: unknown): boolean {
  if (typeof value === "number") return Number.isInteger(value) && !Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.some(hasUnsafeInteger);
  if (value !== null && typeof value === "object") {
    return Object.values(value).some(hasUnsafeInteger);
  }
  return false;
}

const Args = z.array(z.json()).refine(
  (args) => !hasUnsafeInteger(args),
  "integers must be within ±(2^53 - 1); send bigger ones as strings",
);

const NAME = "[A-Za-z_][A-Za-z0-9_]*";

/**
 * How a value crosses into Python and back: as it is, or as LeetCode writes a tree, a linked list,
 * or a list of either.
 */
const ValueType = z.enum(["json", "binary_tree", "linked_list", "binary_trees", "linked_lists"]);
type ValueType = z.infer<typeof ValueType>;

/** Why `value` can't be made into a `kind`, or null when it can. */
function valueProblem(value: unknown, kind: ValueType): string | null {
  if (kind === "json") return null;
  const many = kind === "binary_trees" || kind === "linked_lists";
  const items = many ? value : [value];
  if (!Array.isArray(items) || !items.every(Array.isArray)) {
    return `must be ${many ? "an array of arrays" : "an array"} to make a ${kind}`;
  }
  if (items.flat().length > LIMITS.nodes) return `holds more than ${LIMITS.nodes} values`;
  if (kind.startsWith("binary_tree") && !items.every(isLevelOrder)) {
    return "is not a level-order tree: a value has no parent to hang from";
  }
  return null;
}

/** Whether every value of a level-order list has a free child slot to fill; extra nulls are fine. */
function isLevelOrder(values: unknown[]): boolean {
  let free = 1;
  for (const value of values) {
    if (value !== null && free === 0) return false;
    if (free > 0) free += value === null ? -1 : 1;
  }
  return true;
}

/**
 * One case: `args` for one call of the function, or of `Class.method` on a new instance; or, for a
 * design problem, `calls` on one instance of the `entry` class built from `init` (default none).
 * Keys it doesn't know are dropped.
 */
const Case = z.object({
  id: Id,
  args: Args.optional(),
  init: Args.optional(),
  calls: z.array(
    z.tuple([z.string().regex(new RegExp(`^${NAME}$`), "must be a method name"), Args]),
  ).min(1).max(LIMITS.calls).optional(),
});

/**
 * With `entry` and `cases`, the cases call the function (or `Class.method`, or run `calls` on the
 * class); with neither, the code is a script.
 */
export const PythonRequest = z.object({
  language: z.literal("python"),
  code: Code,
  entry: z.string()
    .regex(new RegExp(`^${NAME}(\\.${NAME})?$`), "must be a function, Class.method or class name")
    .optional(),
  cases: z.array(Case)
    .min(1).max(LIMITS.cases).refine(uniqueIds, "case ids must be unique").optional(),
  /** How each argument and the output cross over; json when left out. */
  types: z.strictObject({ args: z.array(ValueType).optional(), output: ValueType.optional() })
    .optional(),
  /** Arguments to send back as the call left them, for answers made in place. */
  report_args: z.array(z.number().int().nonnegative()).min(1)
    .refine((indexes) => new Set(indexes).size === indexes.length, "must not repeat").optional(),
  time_limit_seconds: TimeLimit,
  label: Label,
}).refine(
  (request) => (request.entry === undefined) === (request.cases === undefined),
  "entry and cases go together; leave both out to run the code as a script",
).superRefine(({ entry, cases, types, report_args }, ctx) => {
  const problem = (message: string) => ctx.addIssue({ code: "custom", message });
  if (!cases) {
    if (types || report_args) problem("types and report_args need cases");
    return;
  }
  for (const { id, args, init, calls } of cases) {
    if ((args === undefined) === (calls === undefined)) {
      problem(`case ${id} needs either args, or calls for a design problem`);
    }
    if (init && !calls) problem(`case ${id}: init goes with calls`);
  }
  const designed = cases.some((item) => item.calls);
  if (designed) {
    if (!cases.every((item) => item.calls)) problem("cases either all have args or all have calls");
    if (entry?.includes(".")) problem("calls need entry to name a class, not Class.method");
    if (types || report_args) problem("types and report_args go with args, not calls");
    return;
  }
  for (const { id, args = [] } of cases) {
    if (types?.args && types.args.length !== args.length) {
      problem(`case ${id} has ${args.length} args, but types.args has ${types.args.length}`);
    } else {
      types?.args?.forEach((kind, index) => {
        const why = valueProblem(args[index], kind);
        if (why) problem(`case ${id}: argument ${index} ${why}`);
      });
    }
    if (report_args?.some((index) => index >= args.length)) {
      problem(`case ${id}: report_args names an argument it doesn't have`);
    }
  }
});

export const SqlRequest = z.object({
  language: z.literal("sql"),
  /** Any SQLite script: queries, data changes, tables, transactions. */
  code: Code,
  /** Each dataset runs the code on a fresh database: `setup` first, then the code, then `check`. */
  datasets: z.array(z.object({
    id: Id,
    setup: z.string().max(LIMITS.setupChars),
    check: z.string().min(1).max(LIMITS.checkChars).optional(),
  })).min(1).max(LIMITS.datasets).refine(uniqueIds, "dataset ids must be unique"),
  time_limit_seconds: TimeLimit,
  label: Label,
});

export const RunRequest = z.discriminatedUnion("language", [PythonRequest, SqlRequest]);

export const CaseResult = z.object({
  id: Id,
  /**
   * What the function returned, made JSON by `types.output`; null when it raised. For `calls`, what
   * each call returned, up to the one that failed. Null too when the result was too large.
   */
  output: z.json(),
  /** Only with `report_args`: those arguments as the call left them; null when it raised. */
  args_after: z.array(z.json()).nullable().optional(),
  error: z.string().nullable(),
  stdout: z.string(),
  duration_seconds: z.number(),
});

const Rows = {
  columns: z.array(z.string()),
  rows: z.array(z.array(z.json())),
};

export const DatasetResult = z.object({
  id: Id,
  /** One entry per statement that ran, in order; a failing statement stops the rest. */
  statements: z.array(z.object({ sql: z.string(), ...Rows, rows_changed: z.number().int() })),
  /** What the dataset's check query returned, once the code has run without an error. */
  check: z.object(Rows).nullable(),
  error: z.string().nullable(),
  duration_seconds: z.number(),
});

/** The lines a sandbox writes, one JSON object each: ready, then results or output, then done. */
export const SandboxMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("result"), result: z.unknown() }),
  z.object({ type: z.literal("output"), text: z.string() }),
  z.object({
    type: z.literal("done"),
    status: z.enum(["ok", "error"]),
    error: z.string().nullable(),
  }),
]);

export type RunRequest = z.infer<typeof RunRequest>;
export type CaseResult = z.infer<typeof CaseResult>;
export type DatasetResult = z.infer<typeof DatasetResult>;
export type SandboxMessage = z.infer<typeof SandboxMessage>;

export interface RunResponse {
  /**
   * ok: the code loaded and every case or dataset ran (each may hold its own error); a script ran
   * to its end.
   * error: the code could not run at all, such as a syntax error; a script raised; or the code went
   * deeper than the sandbox's stack, which ends the run with results and stdout as far as they got.
   * timeout: the time limit ran out; results and stdout hold what came before it.
   * crashed: the sandbox died or broke the protocol, such as by sending too much.
   */
  status: "ok" | "error" | "timeout" | "crashed";
  error: string | null;
  /** Case results for Python, dataset results for SQL, in the order they ran; none for a script. */
  results: (CaseResult | DatasetResult)[];
  /** What a script printed, stderr included, up to the limit; only on scripts. */
  stdout?: string;
  duration_seconds: number;
}
