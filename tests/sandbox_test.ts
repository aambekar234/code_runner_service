/** Real sandboxes, real Pyodide: what a run reports, and what the sandbox keeps out. */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { type CaseResult, type DatasetResult, RunRequest } from "../src/contract.ts";
import { Sandbox } from "../src/sandbox.ts";

async function runOnce(request: Record<string, unknown>) {
  const sandbox = await Sandbox.start();
  return await sandbox.run(RunRequest.parse(request));
}

function python(code: string, args: unknown[][], extra: Record<string, unknown> = {}) {
  const cases = args.map((caseArgs, i) => ({ id: `t${i + 1}`, args: caseArgs }));
  return runOnce({ language: "python", code, entry: "solve", cases, ...extra });
}

function script(code: string, extra: Record<string, unknown> = {}) {
  return runOnce({ language: "python", code, ...extra });
}

/** Cases numbered t1, t2, …: each `{ args }`, or `{ init, calls }` for a design problem. */
function cases(
  code: string,
  entry: string,
  items: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
) {
  const numbered = items.map((item, i) => ({ id: `t${i + 1}`, ...item }));
  return runOnce({ language: "python", code, entry, cases: numbered, ...extra });
}

const outputs = (response: { results: unknown[] }) =>
  (response.results as CaseResult[]).map((result) => result.output);
const errors = (response: { results: unknown[] }) =>
  (response.results as CaseResult[]).map((result) => result.error);

/** Only Linux gives sandboxes the bigger stack (see sandbox.ts). */
const linux = Deno.build.os === "linux";

function sql(
  code: string,
  datasets: Record<string, string>[],
  extra: Record<string, unknown> = {},
) {
  return runOnce({ language: "sql", code, datasets, ...extra });
}

/** One function, many behaviours: each case passes the name of the one it wants. */
const CASES = `
import sys
from pyodide.code import run_js

class Broken(Exception):
    def __str__(self):
        raise ValueError("no message")

def solve(kind):
    if kind == "sum":
        return [1 + 2, "three", None]
    if kind == "print":
        print("hello")
        return True
    if kind == "flood":
        print("x" * 10_000)
    if kind == "raise":
        return 1 / 0
    if kind == "broken":
        raise Broken()
    if kind == "set":
        return {1, 2}
    if kind == "big_int":
        return 2**64
    if kind == "huge":
        return "x" * 200_000
    if kind == "bytes":
        sys.stdout.write(b"hi")
    if kind == "memory":
        return len(bytearray(600 * 1024 * 1024))
    if kind == "input":
        return input()
    if kind == "listen":
        return run_js("Deno.listen({ port: 0 })")
    if kind == "websocket":
        return run_js('new WebSocket("ws://example.com")')
    if kind == "env":
        return run_js("Deno.env.toObject()")
    if kind == "file":
        return run_js('Deno.readTextFileSync("/etc/hostname")')
    if kind == "program":
        return run_js('new Deno.Command("/bin/ls").outputSync()')
    if kind == "tuple_big_int":
        return (1, (2**64,))
    if kind == "js_memory":
        return run_js("const a = []; for (let i = 0; i < 40; i++) a.push(new Uint8Array(128 << 20).fill(1))")
`;

Deno.test("python: each case reports its output, prints and errors", async () => {
  const kinds = [
    "sum",
    "print",
    "flood",
    "raise",
    "broken",
    "set",
    "big_int",
    "huge",
    "bytes",
    "tuple_big_int",
  ];
  const response = await python(CASES, kinds.map((kind) => [kind]));
  assertEquals(response.status, "ok");
  const [sum, printed, flood, raised, broken, set, bigInt, huge, bytes, tupleBigInt] = response
    .results as CaseResult[];
  assertEquals(sum.output, [3, "three", null]);
  assertEquals(printed.stdout, "hello\n");
  assertEquals(flood.stdout, "x".repeat(4_000) + "\n[output cut off]");
  assertEquals(raised.error, "ZeroDivisionError: division by zero (line 18)");
  assertEquals(raised.output, null);
  assertEquals(broken.error, "Broken (line 20)");
  assertStringIncludes(set.error!, "not plain JSON data");
  assertStringIncludes(bigInt.error!, "return it as a string");
  assertStringIncludes(huge.error!, "larger than 100000 bytes");
  assertStringIncludes(bytes.error!, "TypeError: write() argument must be str");
  assertStringIncludes(tupleBigInt.error!, "return it as a string");
});

Deno.test("python: memory runs out inside the case, not the sandbox", async () => {
  // Only Linux caps the sandbox's JavaScript memory (see sandbox.ts).
  const kinds = ["memory", "input", ...(Deno.build.os === "linux" ? ["js_memory"] : [])];
  const response = await python(CASES, kinds.map((kind) => [kind]));
  assertEquals(response.status, "ok");
  const [memory, input, jsMemory] = response.results as CaseResult[];
  assertEquals(memory.error, "MemoryError (line 30)");
  assertStringIncludes(input.error!, "EOFError: input() is not available here");
  if (jsMemory) assertStringIncludes(jsMemory.error!, "RangeError");
});

Deno.test("python: the solution has no network, environment, files or programs", async () => {
  const kinds = ["listen", "websocket", "env", "file", "program"];
  const response = await python(CASES, kinds.map((kind) => [kind]));
  assertEquals(response.status, "ok");
  for (const result of response.results as CaseResult[]) {
    assert(result.error?.includes("NotCapable"), `${result.id} got ${result.error}`);
  }
});

Deno.test("python: code that cannot load is a run error", async () => {
  const syntax = await python("def solve(:\n    pass\n", [[]]);
  assertEquals(syntax.status, "error");
  assertEquals(syntax.error, "SyntaxError: invalid syntax (line 1)");

  const missing = await python("def other():\n    pass\n", [[]]);
  assertEquals(missing.error, "the code defines no function named 'solve'");

  const crashing = await python("x = 1\nundefined_name\n", [[]]);
  assertEquals(crashing.error, "NameError: name 'undefined_name' is not defined (line 2)");
});

Deno.test("python: a run past its time limit keeps the cases that finished", async () => {
  const code = "def solve(n):\n    while n:\n        pass\n    return n\n";
  const response = await python(code, [[0], [1]], { time_limit_seconds: 1 });
  assertEquals(response.status, "timeout");
  assertEquals(response.results.length, 1);
  assertEquals((response.results[0] as CaseResult).output, 0);
});

Deno.test("python: a sandbox that breaks the protocol is reported as crashed", async () => {
  const say = (js: string) =>
    python(`from pyodide.code import run_js\ndef solve():\n    run_js(${JSON.stringify(js)})\n`, [
      [],
    ]);

  const garbage = await say('console.log("not json")');
  assertEquals(garbage.status, "crashed");
  assertStringIncludes(garbage.error!, "not JSON");

  const flood = await say('console.log("x".repeat(6e6))');
  assertEquals(flood.status, "crashed");
  assertStringIncludes(flood.error!, "more than");

  const forged = await say(
    'console.log(JSON.stringify({ type: "result", result: { id: "zzz", output: 1, error: null, stdout: "", duration_seconds: 0 } }))',
  );
  assertEquals(forged.status, "crashed");
  assertStringIncludes(forged.error!, "out of order");

  const output = await say('console.log(JSON.stringify({ type: "output", text: "x" }))');
  assertEquals(output.status, "crashed");
  assertStringIncludes(output.error!, "unexpected output message");
});

Deno.test("python: Class.method calls the method on a new instance per case", async () => {
  // List is never imported: Python 3.14 doesn't evaluate annotations, so LeetCode code loads as is.
  const code = `class Solution:
    def __init__(self):
        self.calls = 0

    def twoSum(self, nums: List[int], target: int) -> List[int]:
        self.calls += 1
        where = {}
        for i, n in enumerate(nums):
            if target - n in where:
                return [where[target - n], i, self.calls]
            where[n] = i
`;
  const response = await cases(code, "Solution.twoSum", [
    { args: [[2, 7, 11, 15], 9] },
    { args: [[3, 2, 4], 6] },
  ]);
  assertEquals(response.status, "ok");
  assertEquals(outputs(response), [[0, 1, 1], [1, 2, 1]]);
  assert(!("args_after" in response.results[0]), "args_after only comes with report_args");

  const noClass = await cases("def f():\n    pass\n", "Solution.f", [{ args: [] }]);
  assertEquals(noClass.error, "the code defines no class named 'Solution'");
  const noMethod = await cases("class Solution:\n    pass\n", "Solution.f", [{ args: [] }]);
  assertEquals(noMethod.error, "the class 'Solution' has no method named 'f'");
  const raising = await cases(
    `class Meta(type):
    @property
    def f(cls):
        raise ValueError("no")

class Solution(metaclass=Meta):
    pass
`,
    "Solution.f",
    [{ args: [] }],
  );
  assertEquals(raising.status, "error");
  assertEquals(raising.error, "ValueError: no (line 4)");
});

Deno.test("python: calls build the class once per case and call it in order", async () => {
  const lru = `from collections import OrderedDict

class LRUCache:
    def __init__(self, capacity):
        self.capacity = capacity
        self.items = OrderedDict()

    def get(self, key):
        if key not in self.items:
            return -1
        self.items.move_to_end(key)
        return self.items[key]

    def put(self, key, value):
        self.items[key] = value
        self.items.move_to_end(key)
        if len(self.items) > self.capacity:
            self.items.popitem(last=False)
`;
  const calls = [
    ["put", [1, 1]],
    ["put", [2, 2]],
    ["get", [1]],
    ["put", [3, 3]],
    ["get", [2]],
    ["put", [4, 4]],
    ["get", [1]],
    ["get", [3]],
    ["get", [4]],
  ];
  const response = await cases(lru, "LRUCache", [{ init: [2], calls }, { init: [1], calls }]);
  assertEquals(response.status, "ok");
  assertEquals(outputs(response), [
    [null, null, 1, null, -1, null, -1, 3, 4],
    [null, null, -1, null, -1, null, -1, -1, 4],
  ]);
  assertEquals(errors(response), [null, null]);

  const noClass = await cases("def f():\n    pass\n", "f", [{ calls: [["f", []]] }]);
  assertEquals(noClass.error, "the code defines no class named 'f'");
});

Deno.test("python: calls stop at the first that fails and keep what came before", async () => {
  const code = `class Stack:
    def __init__(self):
        self.items = []

    def push(self, x):
        self.items.append(x)
        return self.items

    def pop(self):
        return self.items.pop()

    def seen(self):
        return {1}
`;
  const response = await cases(code, "Stack", [
    { calls: [["push", [1]], ["push", [2]], ["pop", []], ["pop", []], ["pop", []]] },
    { calls: [["push", [1]], ["nope", []]] },
    { calls: [["seen", []]] },
    { init: [1], calls: [["pop", []]] },
  ]);
  assertEquals(response.status, "ok");
  const [popped, missing, notJson, badInit] = response.results as CaseResult[];
  // Each output is as it was when returned, though push hands back the list later calls empty.
  assertEquals(popped.output, [[1], [1, 2], 2, 1]);
  assertEquals(popped.error, "call 5 (pop): IndexError: pop from empty list (line 10)");
  assertEquals(missing.output, [[1]]);
  assertEquals(
    missing.error,
    "call 2 (nope): AttributeError: 'Stack' object has no attribute 'nope'",
  );
  assertEquals(notJson.output, []);
  assertStringIncludes(notJson.error!, "call 1 (seen): returned a value that is not plain JSON");
  assertEquals(badInit.output, []);
  assertStringIncludes(badInit.error!, "init: TypeError");
});

Deno.test("python: trees cross over as LeetCode's level-order lists", async () => {
  const depth = await cases(
    "def maxDepth(root):\n    return 0 if root is None else 1 + max(maxDepth(root.left), maxDepth(root.right))\n",
    "maxDepth",
    [{ args: [[3, 9, 20, null, null, 15, 7]] }, { args: [[]] }, { args: [[1, null, 2]] }],
    { types: { args: ["binary_tree"] } },
  );
  assertEquals(outputs(depth), [3, 0, 2]);

  const code = `def solve(kind, root):
    if kind == "invert":
        return invert(root)
    if kind == "wrong":
        return [1, 2]
    if kind == "twice":
        root.left = root.right = TreeNode(5)
    return root

def invert(root: Optional[TreeNode]) -> Optional[TreeNode]:
    if root:
        root.left, root.right = invert(root.right), invert(root.left)
    return root
`;
  const response = await cases(code, "solve", [
    { args: ["invert", [4, 2, 7, 1, 3, 6, 9]] },
    { args: ["same", [1, null, 2, 3]] },
    { args: ["same", []] },
    { args: ["wrong", [1]] },
    { args: ["twice", [1]] },
  ], { types: { args: ["json", "binary_tree"], output: "binary_tree" } });
  assertEquals(response.status, "ok");
  assertEquals(outputs(response).slice(0, 3), [[4, 7, 2, 9, 6, 3, 1], [1, null, 2, 3], []]);
  assertEquals(errors(response).slice(3), [
    "output: TypeError: expected a TreeNode or None, got list",
    "output: ValueError: the tree reaches the same node twice",
  ]);

  const unbuildable = await cases(
    "class TreeNode:\n    def __init__(self):\n        pass\n\ndef solve(root):\n    return 1\n",
    "solve",
    [{ args: [[1]] }],
    { types: { args: ["binary_tree"] } },
  );
  assertStringIncludes(errors(unbuildable)[0]!, "arguments: TypeError");

  // LeetCode's older node took only a value; the solution's own class builds its inputs.
  const own = await cases(
    `class TreeNode:
    def __init__(self, x):
        self.val = x
        self.left = None
        self.right = None

def solve(root):
    return [isinstance(root, TreeNode), root.left.val, root.right]
`,
    "solve",
    [{ args: [[1, 2]] }],
    { types: { args: ["binary_tree"] } },
  );
  assertEquals(outputs(own), [[true, 2, null]]);
});

Deno.test("python: linked lists cross over as lists of their values", async () => {
  const code = `def solve(kind, a, b):
    if kind == "reverse":
        previous = None
        while a:
            a.next, previous, a = previous, a, a.next
        return previous
    if kind == "merge":
        tail = head = ListNode()
        while a and b:
            if a.val <= b.val:
                tail.next, a = a, a.next
            else:
                tail.next, b = b, b.next
            tail = tail.next
        tail.next = a or b
        return head.next
    if kind == "loop":
        a.next.next = a
    return a
`;
  const response = await cases(code, "solve", [
    { args: ["reverse", [1, 2, 3, 4, 5], []] },
    { args: ["merge", [1, 2, 4], [1, 3, 4]] },
    { args: ["same", [], []] },
    { args: ["loop", [1, 2], []] },
  ], { types: { args: ["json", "linked_list", "linked_list"], output: "linked_list" } });
  assertEquals(response.status, "ok");
  assertEquals(outputs(response), [[5, 4, 3, 2, 1], [1, 1, 2, 3, 4, 4], [], null]);
  assertEquals(errors(response)[3], "output: ValueError: the linked list loops back on itself");

  const own = await cases(
    `class ListNode:
    def __init__(self, x):
        self.val = x
        self.next = None

def solve(head):
    return [isinstance(head, ListNode), head.next.val]
`,
    "solve",
    [{ args: [[1, 2]] }],
    { types: { args: ["linked_list"] } },
  );
  assertEquals(outputs(own), [[true, 2]]);
});

Deno.test("python: lists of trees and of linked lists cross over item by item", async () => {
  const merged = await cases(
    `def mergeKLists(lists):
    values = []
    for node in lists:
        while node:
            values.append(node.val)
            node = node.next
    head = None
    for val in sorted(values, reverse=True):
        head = ListNode(val, head)
    return head
`,
    "mergeKLists",
    [{ args: [[[1, 4, 5], [1, 3, 4], [2, 6]]] }, { args: [[]] }, { args: [[[]]] }],
    { types: { args: ["linked_lists"], output: "linked_list" } },
  );
  assertEquals(outputs(merged), [[1, 1, 2, 3, 4, 4, 5, 6], [], []]);

  // The cache hands the same subtrees to several trees, as many answers do.
  const generated = await cases(
    `from functools import cache

def generateTrees(n):
    @cache
    def build(lo, hi):
        if lo > hi:
            return [None]
        return [TreeNode(root, left, right) for root in range(lo, hi + 1)
                for left in build(lo, root - 1) for right in build(root + 1, hi)]
    return build(1, n)
`,
    "generateTrees",
    [{ args: [3] }],
    { types: { output: "binary_trees" } },
  );
  assertEquals(outputs(generated), [
    [[1, null, 2, null, 3], [1, null, 3, 2], [2, 1, 3], [3, 1, null, null, 2], [3, 2, null, 1]],
  ]);

  const echoed = await cases(
    "def echo(trees):\n    return trees\n",
    "echo",
    [{ args: [[[1, null, 2], [], [3]]] }, { args: [[]] }],
    { types: { args: ["binary_trees"], output: "binary_trees" } },
  );
  assertEquals(outputs(echoed), [[[1, null, 2], [], [3]], []]);

  const notList = await cases(
    "def one(n):\n    return TreeNode(n)\n",
    "one",
    [{ args: [1] }],
    { types: { output: "binary_trees" } },
  );
  assertEquals(errors(notList), ["output: TypeError: expected a list, got TreeNode"]);
});

Deno.test("python: report_args sends back arguments as an in-place answer left them", async () => {
  const code = `def solve(kind, nums):
    if kind == "sort":
        nums.sort()
    if kind == "dedupe":
        k = 0
        for x in nums:
            if k == 0 or x != nums[k - 1]:
                nums[k] = x
                k += 1
        return k
    if kind == "rotate":
        nums[:] = [list(row) for row in zip(*nums[::-1])]
    if kind == "raise":
        nums.append(1)
        raise ValueError("no")
    if kind == "huge":
        nums.append("x" * 200_000)
`;
  const response = await cases(code, "solve", [
    { args: ["sort", [2, 0, 2, 1, 1, 0]] },
    { args: ["dedupe", [1, 1, 2]] },
    { args: ["rotate", [[1, 2], [3, 4]]] },
    { args: ["raise", []] },
    { args: ["huge", []] },
  ], { report_args: [1] });
  const results = response.results as CaseResult[];
  assertEquals(results.map((result) => [result.output, result.args_after]), [
    [null, [[0, 0, 1, 1, 2, 2]]],
    [2, [[1, 2, 2]]],
    [null, [[[3, 1], [4, 2]]]],
    [null, null],
    [null, null],
  ]);
  assertEquals(results[3].error, "ValueError: no (line 15)");
  assertStringIncludes(results[4].error!, "larger than 100000 bytes");

  const flattened = await cases(
    `def flatten(root):
    node = root
    while node:
        if node.left:
            last = node.left
            while last.right:
                last = last.right
            last.right, node.right, node.left = node.right, node.left, None
        node = node.right
`,
    "flatten",
    [{ args: [[1, 2, 5, 3, 4, null, 6]] }],
    { types: { args: ["binary_tree"] }, report_args: [0] },
  );
  assertEquals((flattened.results[0] as CaseResult).args_after, [
    [1, null, 2, null, 3, null, 4, null, 5, null, 6],
  ]);

  const reorder = await cases(
    `def reorderList(head):
    nodes = []
    while head:
        nodes.append(head)
        head = head.next
    i, j = 0, len(nodes) - 1
    while i < j:
        nodes[i].next = nodes[j]
        i += 1
        if i == j:
            break
        nodes[j].next = nodes[i]
        j -= 1
    nodes[i].next = None
`,
    "reorderList",
    [{ args: [[1, 2, 3, 4]] }, { args: [[1, 2, 3, 4, 5]] }],
    { types: { args: ["linked_list"] }, report_args: [0] },
  );
  assertEquals(
    (reorder.results as CaseResult[]).map((result) => result.args_after),
    [[[1, 4, 2, 3]], [[1, 5, 2, 4, 3]]],
  );
});

Deno.test({
  name: "python: cases recurse deep enough for a deep tree",
  ignore: !linux,
  fn: async () => {
    // A tree leaning right, 5,000 levels deep: [1, null, 2, null, 3, ...].
    const leaning = [1, ...Array.from({ length: 4_999 }, (_, i) => [null, i + 2]).flat()];
    const depth = await cases(
      "def maxDepth(root):\n    return 0 if root is None else 1 + max(maxDepth(root.left), maxDepth(root.right))\n",
      "maxDepth",
      [{ args: [leaning] }],
      { types: { args: ["binary_tree"] } },
    );
    assertEquals(outputs(depth), [5_000]);

    // The most values an argument may hold, as one long list and as one leaning tree.
    const longList = Array.from({ length: 100_000 }, (_, i) => i);
    const leaningTree = [1, ...Array.from({ length: 49_999 }, (_, i) => [null, i + 2]).flat()];
    const largest = await cases("def f(head, root):\n    return 1\n", "f", [
      { args: [longList, leaningTree] },
      { args: [[], []] },
    ], { types: { args: ["linked_list", "binary_tree"] } });
    assertEquals(largest.status, "ok");
    assertEquals(outputs(largest), [1, 1]);
  },
});

Deno.test("python: endless recursion in a case is its own error; scripts keep the default limit", async () => {
  const code = `import sys

def solve(kind):
    if kind == "endless":
        return solve(kind)
    return sys.getrecursionlimit()
`;
  const response = await cases(code, "solve", [{ args: ["endless"] }, { args: ["limit"] }]);
  assertEquals(response.status, "ok");
  assertEquals(errors(response)[0], "RecursionError: maximum recursion depth exceeded (line 5)");
  assertEquals(outputs(response)[1], linux ? 20_000 : 1_000);

  const limit = await script("import sys\nprint(sys.getrecursionlimit())\n");
  assertEquals(limit.stdout, "1000\n");
});

Deno.test("python: a value nested too deep for the runner is that case's error", async () => {
  // Dicts and lists in turn, `depth` of them, around a number.
  const code = `def nested(depth):
    v = 1
    for level in range(depth):
        v = [v] if level % 2 else {"k": v}
    return v

def solve(depth):
    return nested(depth)

def fill(depth, box):
    box.extend(nested(depth - 1) for _ in range(2))

class Maker:
    def make(self, depth):
        return nested(depth)
`;
  const output = await cases(code, "solve", [{ args: [500] }, { args: [501] }, { args: [1] }]);
  assertEquals(output.status, "ok");
  assertEquals(errors(output), [null, "returned a value nested more than 500 levels deep", null]);
  assertEquals(outputs(output)[2], { k: 1 });

  const after = await cases(code, "fill", [{ args: [500, []] }, { args: [501, []] }], {
    report_args: [1],
  });
  assertEquals(errors(after), [
    null,
    "args_after: returned a value nested more than 500 levels deep",
  ]);

  const calls = await cases(code, "Maker", [{ calls: [["make", [500]], ["make", [501]]] }]);
  assertEquals(errors(calls), ["call 2 (make): returned a value nested more than 500 levels deep"]);
  assertEquals((outputs(calls)[0] as unknown[]).length, 1);
});
Deno.test("python script: LeetCode's ListNode and TreeNode are there too", async () => {
  const response = await script("print(ListNode(1).val, TreeNode(2).left)\n");
  assertEquals(response.stdout, "1 None\n");
});

Deno.test("python script: runs top to bottom and returns what it printed", async () => {
  const code = `import sys
print("one")
print("two", file=sys.stderr)
if __name__ == "__main__":
    print("main")
`;
  const response = await script(code);
  assertEquals(response.status, "ok");
  assertEquals(response.error, null);
  assertEquals(response.results, []);
  assertEquals(response.stdout, "one\ntwo\nmain\n");

  const exited = await script("import sys\nprint('bye')\nsys.exit(0)\nprint('never')\n");
  assertEquals(exited.status, "ok");
  assertEquals(exited.stdout, "bye\n");

  const tested = await script(`import unittest
class Add(unittest.TestCase):
    def test_add(self):
        self.assertEqual(1 + 1, 2)
unittest.main()
`);
  assertEquals(tested.status, "ok");
  assertStringIncludes(tested.stdout!, "Ran 1 test");
});

Deno.test("python script: an error names its line and keeps what printed before it", async () => {
  const raised = await script("print('before')\nx = 1 / 0\nprint('after')\n");
  assertEquals(raised.status, "error");
  assertEquals(raised.error, "ZeroDivisionError: division by zero (line 2)");
  assertEquals(raised.stdout, "before\n");

  const syntax = await script("print('x'\n");
  assertEquals(syntax.status, "error");
  assertStringIncludes(syntax.error!, "SyntaxError");
  assertEquals(syntax.stdout, "");

  const input = await script("name = input('Name? ')\n");
  assertEquals(
    input.error,
    "EOFError: input() is not available here: write the values into the code instead (line 1)",
  );
  assertEquals(input.stdout, "Name? ");
  for (const read of ["sys.stdin.read()", "sys.stdin.buffer.readline()", "next(iter(sys.stdin))"]) {
    const response = await script(`import sys\n${read}\n`);
    assertStringIncludes(response.error!, "EOFError: input() is not available here", read);
  }
  assertStringIncludes((await script("open(0).read()\n")).error!, "OSError");
});

Deno.test("python script: a run past its time limit keeps what it printed", async () => {
  const stuck = await script("print('start')\nwhile True:\n    pass\n", { time_limit_seconds: 1 });
  assertEquals(stuck.status, "timeout");
  assertEquals(stuck.stdout, "start\n");

  const flood = await script("while True:\n    print('x' * 100)\n", { time_limit_seconds: 1 });
  assertEquals(flood.status, "timeout");
  assert(flood.stdout!.length < 4_100);
  assertStringIncludes(flood.stdout!, "[output cut off]");

  const empty = await script("while True:\n    print(end='')\n", { time_limit_seconds: 1 });
  assertEquals(empty.status, "timeout");
  assertEquals(empty.stdout, "");
});

Deno.test("python: endless recursion is a RecursionError on its line", async () => {
  const response = await script("def f():\n    return f()\nf()\n");
  assertEquals(response.status, "error");
  assertEquals(response.error, "RecursionError: maximum recursion depth exceeded (line 2)");
});

Deno.test({
  name: "python: deep recursion through C code and long chains stay within the stack",
  ignore: !linux,
  fn: async () => {
    const str = await script(
      'class A:\n    def __str__(self):\n        return f"{self}"\nprint(A())\n',
    );
    assertEquals(str.error, "RecursionError: maximum recursion depth exceeded (line 3)");

    const chain = await script(`class Node:
    def __init__(self, nxt):
        self.next = nxt
head = None
for _ in range(100_000):
    head = Node(head)
del head
print("freed")
`);
    assertEquals(chain.status, "ok");
    assertEquals(chain.stdout, "freed\n");

    const deep = await script(`import sys
sys.setrecursionlimit(10**6)
def f(n):
    if n == 0:
        raise ValueError("bottom")
    return f(n - 1)
f(100_000)
`);
    assertEquals(deep.error, "ValueError: bottom (line 5)");
  },
});

Deno.test({
  name: "python: the bigger stack takes none of the memory Python may use",
  ignore: !linux,
  fn: async () => {
    const memory = await script("print(len(bytearray(200 * 1024 * 1024)))\n");
    assertEquals(memory.stdout, `${200 * 1024 * 1024}\n`);
  },
});

Deno.test("python: code deeper than the stack is a run error that says so", async () => {
  const code = `import sys
sys.setrecursionlimit(10**7)
print("going down")
def f():
    return f()
f()
`;
  const response = await script(code);
  assertEquals(response.status, "error");
  assertStringIncludes(response.error!, "RecursionError: the code nested or recursed deeper");
  assertEquals(response.stdout, "going down\n");
});

Deno.test("sql: a script runs statement by statement, then the check", async () => {
  const code = `
    CREATE TABLE logins (user_id INT, day TEXT);
    INSERT INTO logins VALUES (1, 'mon'), (1, 'tue'), (2, 'mon');
    -- a trigger body holds semicolons of its own
    CREATE TRIGGER no_sunday BEFORE INSERT ON logins
      WHEN NEW.day = 'sun' BEGIN SELECT RAISE(ABORT, 'closed; come back monday'); END;
    SELECT user_id, COUNT(*) AS days FROM logins GROUP BY user_id ORDER BY user_id;
    BEGIN; DELETE FROM logins; ROLLBACK;
    UPDATE logins SET day = 'wed' WHERE user_id = 2; -- the last one
  `;
  const response = await sql(code, [{ id: "d1", setup: "", check: "SELECT COUNT(*) FROM logins" }]);
  assertEquals(response.status, "ok");
  const [dataset] = response.results as DatasetResult[];
  assertEquals(dataset.error, null);
  assertEquals(dataset.statements.length, 8);
  assertEquals(dataset.statements[1].rows_changed, 3);
  assertStringIncludes(dataset.statements[2].sql, "END;");
  assertEquals(dataset.statements[3].columns, ["user_id", "days"]);
  assertEquals(dataset.statements[3].rows, [[1, 2], [2, 1]]);
  assertEquals(dataset.statements[7].rows_changed, 1);
  assertEquals(dataset.check, { columns: ["COUNT(*)"], rows: [[3]] });
});

Deno.test("sql: every dataset gets a fresh database", async () => {
  const response = await sql("INSERT INTO t VALUES (9); SELECT COUNT(*) FROM t;", [
    { id: "one", setup: "CREATE TABLE t (x INT); INSERT INTO t VALUES (1);" },
    { id: "two", setup: "CREATE TABLE t (x INT); INSERT INTO t VALUES (1), (2);" },
  ]);
  const [one, two] = response.results as DatasetResult[];
  assertEquals(one.statements[1].rows, [[2]]);
  assertEquals(two.statements[1].rows, [[3]]);
});

Deno.test("sql: errors stop the dataset and say where", async () => {
  const datasetError = async (code: string, setup = "") =>
    ((await sql(code, [{ id: "d1", setup }])).results[0] as DatasetResult).error ?? "";

  assertEquals(
    await datasetError("SELECT 1; SELECT * FROM missing; SELECT 2;"),
    "statement 2: OperationalError: no such table: missing",
  );
  assertStringIncludes(await datasetError("SELECT 1", "CREATE TABLE"), "setup failed");
  assertStringIncludes(
    await datasetError(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 501) SELECT i FROM n",
    ),
    "more than 500 rows",
  );
  assertStringIncludes(await datasetError("SELECT 9223372036854775807"), "return it as a string");
  assertStringIncludes(
    await datasetError("SELECT length(randomblob(300000000))"),
    "statement 1: MemoryError",
  );
});

Deno.test("sql: code with only comments holds no statements", async () => {
  const response = await sql("-- nothing here\n/* nor here */;", [{ id: "d1", setup: "" }]);
  assertEquals(response.status, "error");
  assertEquals(response.error, "the code holds no SQL statements");
});

Deno.test("sql: a query that never ends hits the time limit", async () => {
  const response = await sql(
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT COUNT(*) FROM n",
    [{ id: "d1", setup: "" }],
    { time_limit_seconds: 1 },
  );
  assertEquals(response.status, "timeout");
});
