import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { RunRequest, RunResponse } from "../src/contract.ts";
import { createHandler, type Runner } from "../src/server.ts";

const TOKEN = "current-token-current-token-1234";
const PREVIOUS = "previous-token-previous-token-12";
const DONE: RunResponse = { status: "ok", error: null, results: [], duration_seconds: 0.01 };
const PYTHON = {
  language: "python",
  code: "def f():\n    return 1\n",
  entry: "f",
  cases: [{ id: "t1", args: [] }],
};

function fakeRunner(result: RunResponse | null = DONE, healthy = true) {
  const received: RunRequest[] = [];
  const runner: Runner = {
    healthy,
    run: (request) => {
      received.push(request);
      return Promise.resolve(result);
    },
  };
  return { runner, received };
}

function post(body: unknown, token: string | null = TOKEN): Request {
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("http://runner/run", { method: "POST", headers, body: text });
}

Deno.test("health is ok once a sandbox has started, and 503 before", async () => {
  const ready = createHandler(fakeRunner().runner, [TOKEN]);
  assertEquals((await ready(new Request("http://runner/health"))).status, 200);
  const starting = createHandler(fakeRunner(DONE, false).runner, [TOKEN]);
  assertEquals((await starting(new Request("http://runner/health"))).status, 503);
});

Deno.test("a run needs the current or the previous token", async () => {
  const handle = createHandler(fakeRunner().runner, [TOKEN, PREVIOUS]);
  assertEquals((await handle(post(PYTHON, null))).status, 401);
  assertEquals((await handle(post(PYTHON, "wrong"))).status, 401);
  assertEquals((await handle(post(PYTHON, TOKEN))).status, 200);
  assertEquals((await handle(post(PYTHON, PREVIOUS))).status, 200);
});

Deno.test("a valid run reaches the runner with defaults filled in", async () => {
  const { runner, received } = fakeRunner();
  const response = await createHandler(runner, [TOKEN])(post(PYTHON));
  assertEquals(await response.json(), DONE);
  assertEquals(received[0].time_limit_seconds, 2);
});

Deno.test("a body that is not JSON, or breaks the contract, is a 400", async () => {
  const handle = createHandler(fakeRunner().runner, [TOKEN]);
  assertEquals((await handle(post("{not json"))).status, 400);
  const invalid = await handle(post({ ...PYTHON, entry: "not a name" }));
  assertEquals(invalid.status, 400);
  assertStringIncludes((await invalid.json()).error, "entry");
  const unpaired = await handle(post({ ...PYTHON, cases: undefined }));
  assertEquals(unpaired.status, 400);
  assertStringIncludes((await unpaired.json()).error, "entry and cases go together");
});

Deno.test("python with neither entry nor cases reaches the runner as a script", async () => {
  const { runner, received } = fakeRunner();
  const { language, code } = PYTHON;
  assertEquals((await createHandler(runner, [TOKEN])(post({ language, code }))).status, 200);
  assert(received[0].language === "python" && received[0].cases === undefined);
});

Deno.test("an integer too big for JSON numbers is a 400, not a changed input", async () => {
  const handle = createHandler(fakeRunner().runner, [TOKEN]);
  const body = JSON.stringify(PYTHON).replace('"args":[]', '"args":[12345678901234567891]');
  const response = await handle(post(body));
  assertEquals(response.status, 400);
  assertStringIncludes((await response.json()).error, "as strings");
});

Deno.test("class methods, design calls, value types and report_args reach the runner", async () => {
  const { runner, received } = fakeRunner();
  const handle = createHandler(runner, [TOKEN]);
  const tree = {
    ...PYTHON,
    entry: "Solution.maxDepth",
    cases: [{ id: "t1", args: [[3, 9, null]] }],
    types: { args: ["binary_tree"], output: "json" },
    report_args: [0],
  };
  const design = { ...PYTHON, entry: "MinStack", cases: [{ id: "t1", calls: [["push", [1]]] }] };
  assertEquals((await handle(post(tree))).status, 200);
  assertEquals((await handle(post(design))).status, 200);
  assertEquals(received[0], { ...tree, time_limit_seconds: 2 } as RunRequest);
  assert(received[1].language === "python");
  assertEquals(received[1].cases, [{ id: "t1", calls: [["push", [1]]] }]);
});

Deno.test("keys a case doesn't know are dropped, as before", async () => {
  const { runner, received } = fakeRunner();
  const body = { ...PYTHON, cases: [{ id: "t1", args: [], expected: 1 }] };
  assertEquals((await createHandler(runner, [TOKEN])(post(body))).status, 200);
  assert(received[0].language === "python");
  assertEquals(received[0].cases, [{ id: "t1", args: [] }]);
});

Deno.test("requests that mix up the question types are a 400 that says why", async () => {
  const handle = createHandler(fakeRunner().runner, [TOKEN]);
  const args = (...items: unknown[][]) => items.map((a, i) => ({ id: `t${i + 1}`, args: a }));
  const calls = [{ id: "t1", calls: [["push", [1]]] }];
  const tree = (...values: unknown[]) => ({
    cases: args([values]),
    types: { args: ["binary_tree"] },
  });
  const bad: [Record<string, unknown>, string][] = [
    [{ entry: "C", cases: [...args([]), { id: "t2", calls: [["f", []]] }] }, "all have calls"],
    [{ entry: "C.m", cases: calls }, "name a class"],
    [{ entry: "C", cases: calls, report_args: [0] }, "go with args"],
    [{ cases: [{ id: "t1", args: [], calls: [["f", []]] }] }, "needs either args, or calls"],
    [{ cases: [{ id: "t1" }] }, "needs either args, or calls"],
    [{ cases: [{ id: "t1", args: [], init: [] }] }, "init goes with calls"],
    [{ cases: [{ id: "t1", args: 5 }] }, "cases[0].args"],
    [{ entry: "C", cases: [{ id: "t1", calls: [["not a name", []]] }] }, "must be a method name"],
    [{ entry: "C", cases: [{ id: "t1", calls: [{ method: "f" }] }] }, "cases[0].calls[0]"],
    [{ entry: "C", cases: [{ id: "t1", calls: Array(1_001).fill(["f", []]) }] }, "cases[0].calls"],
    [{ cases: args([1]), types: { args: ["json", "json"] } }, "has 1 args, but types.args has 2"],
    [{ cases: args([1]), types: { args: ["graph"] } }, "types.args[0]"],
    [{ cases: args([5]), types: { args: ["linked_list"] } }, "must be an array to make"],
    [{ cases: args([[1]]), types: { args: ["linked_lists"] } }, "must be an array of arrays"],
    [{ cases: args([Array(100_001).fill(1)]), types: { args: ["linked_list"] } }, "100000 values"],
    [tree(null, 1), "is not a level-order tree"],
    [tree(1, null, null, 2), "is not a level-order tree"],
    [tree(1, null, null, null, 2), "is not a level-order tree"],
    [{ cases: args([1], []), report_args: [0] }, "case t2: report_args"],
    [{ cases: args([[1]]), report_args: [0, 0] }, "must not repeat"],
    [{ entry: undefined, cases: undefined, types: { output: "binary_tree" } }, "need cases"],
  ];
  for (const [change, reason] of bad) {
    const response = await handle(post({ ...PYTHON, ...change }));
    assertEquals(response.status, 400, JSON.stringify(change).slice(0, 200));
    assertStringIncludes((await response.json()).error, reason);
  }
  // Trees LeetCode writes, trailing nulls and all, are fine.
  const fine = [[], [null], [1, null, 2], [1, 2, null], [1, null, null, null], [
    5,
    4,
    8,
    11,
    null,
    13,
    4,
  ]];
  for (const values of fine) {
    assertEquals((await handle(post({ ...PYTHON, ...tree(...values) }))).status, 200);
  }
});

Deno.test("a busy runner is a 503 with Retry-After", async () => {
  const response = await createHandler(fakeRunner(null).runner, [TOKEN])(post(PYTHON));
  assertEquals(response.status, 503);
  assertEquals(response.headers.get("retry-after"), "1");
});

Deno.test("unknown paths and wrong methods are refused", async () => {
  const handle = createHandler(fakeRunner().runner, [TOKEN]);
  assertEquals((await handle(new Request("http://runner/run"))).status, 405);
  assertEquals((await handle(new Request("http://runner/health", { method: "POST" }))).status, 405);
  assertEquals((await handle(new Request("http://runner/other"))).status, 404);
});
