# code_runner_service

A small HTTP service that runs untrusted Python and SQL in a WebAssembly sandbox and tells you
exactly what came out. It never decides right or wrong: you keep the expected answers and the
judging.

## Why

AI products keep generating code and asking people to write it: tutors, interview agents, coding
assistants, eval harnesses. At some point that code has to actually run, safely.

- **Check before you show.** Run the model's reference solution against the tests it wrote, and
  catch a wrong test before a learner ever sees it.
- **Grade what comes back.** Run a learner's submission against hidden cases. Expected answers never
  enter the sandbox, so code can't read them or fake a pass.
- **Give an agent a tool.** Let the model try code and read the real output instead of guessing.
- **Deploy anywhere.** No privileged containers, VMs or KVM: one Docker image that runs on any
  container platform, including the ones that forbid privileged mode. It needs Docker's default
  unlimited hard stack limit (see Configuration).
- **Fast.** Sandboxes are loaded ahead of time, so a run usually takes tens of milliseconds.

## How it works

- Each run gets its own Deno process running [Pyodide](https://pyodide.org) (CPython 3.14 compiled
  to WebAssembly) with every permission off: no network, environment, files or programs.
- A process runs one job and is then killed and replaced, so nothing carries over between runs.
- Python runs a named function once per test case, or the whole file as a script that returns what
  it printed. It also takes LeetCode's shapes: `class Solution` methods, design problems (a sequence
  of calls on one object), trees and linked lists, and answers made in place. SQL runs any SQLite
  script on a fresh database per dataset, then an optional check query, so data changes can be
  graded too.
- There is no input: `input()` and reads from `sys.stdin` raise an `EOFError` that says so.
- Memory and time are capped per run; everything the sandbox sends back is size-limited and
  validated.

## Quick start

```bash
export RUNNER_TOKEN=$(openssl rand -hex 32)
docker build -t code-runner .
docker run --rm -p 8080:8080 -e RUNNER_TOKEN code-runner
```

```bash
curl -s localhost:8080/run -H "Authorization: Bearer $RUNNER_TOKEN" -d '{
  "language": "python",
  "code": "def add(a, b):\n    return a + b\n",
  "entry": "add",
  "cases": [{ "id": "t1", "args": [2, 3] }, { "id": "t2", "args": ["a", 1] }]
}'
```

```json
{
  "status": "ok",
  "error": null,
  "results": [
    { "id": "t1", "output": 5, "error": null, "stdout": "", "duration_seconds": 0.00002 },
    {
      "id": "t2",
      "output": null,
      "error": "TypeError: can only concatenate str (not \"int\") to str (line 2)",
      "stdout": "",
      "duration_seconds": 0.00004
    }
  ],
  "duration_seconds": 0.018
}
```

## API

`POST /run` with `Authorization: Bearer <RUNNER_TOKEN>`. `GET /health` answers 200 once a sandbox is
ready.

**Python:** `code`, the `entry` function to call, and `cases` of `{ id, args }`. Arguments and
return values are plain JSON; integers beyond ±(2^53 − 1) travel as strings, and a value with lists
and dicts nested more than 500 deep is that case's error. The rest is optional:

- **`entry: "Solution.twoSum"`** calls the method on a new `Solution()` per case.
- **Design problems:** `entry` names a class, and each case is `{ id, init, calls }` instead of
  `args`, at most 1,000 calls. The class is built from `init` (default `[]`), then each
  `[method, args]` call runs on it in order. `output` lists what each call returned; the first call
  that fails ends the case, keeps the outputs before it, and is named in `error`
  (`call 3 (pop): IndexError: ...`, or `init: ...`).

  ```json
  {
    "entry": "LRUCache",
    "cases": [{ "id": "t1", "init": [2], "calls": [["put", [1, 1]], ["get", [1]], ["get", [3]]] }]
  }
  ```
  → `"output": [null, 1, -1]`
- **`types`** says how each argument and the output cross over: `json` (the default), `binary_tree`
  (LeetCode's level-order list, `[1,null,2]`), `linked_list` (a list of values), or a list of
  either, `binary_trees` and `linked_lists`. A tree or list argument holds at most 100,000 values,
  and a tree with a value that has no parent is a 400 (extra nulls at the end are fine). `ListNode`
  and `TreeNode` exist with LeetCode's fields, in scripts too; a solution that defines its own gets
  its own. When making the arguments, the output or `args_after` fails, `error` starts with which:
  `output: TypeError: expected a TreeNode or None, got list`.

  ```json
  {
    "entry": "Solution.invertTree",
    "types": { "args": ["binary_tree"], "output": "binary_tree" },
    "cases": [{ "id": "t1", "args": [[4, 2, 7]] }]
  }
  ```
  → `"output": [4, 7, 2]`
- **`report_args`** lists arguments to send back as the call left them, for answers made in place:
  `"report_args": [0]` on `[[1, 1, 2]]` → `"output": 2, "args_after": [[1, 2, 2]]`. Results carry
  `args_after` only when it is asked for.

On Linux, cases run with a recursion limit of 20,000, so recursive answers reach the bottom of deep
trees; scripts, and sandboxes elsewhere, keep Python's default. Elsewhere the default stack is also
too small to free lists or trees of more than a few thousand nodes (see Security model).

**Python script:** `code` alone, with neither `entry` nor `cases`. The file runs as `__main__`, and
the response's `stdout` holds what it printed, stderr included, up to 4,000 characters. `status` is
`ok` when it ran to the end and `error` when it raised, with the exception and its line in `error`:

```json
{
  "status": "error",
  "error": "ZeroDivisionError: division by zero (line 2)",
  "results": [],
  "stdout": "before\n",
  "duration_seconds": 0.012
}
```

**SQL:** `code` (any SQLite script) and `datasets` of `{ id, setup, check? }`:

```json
{
  "language": "sql",
  "code": "UPDATE users SET active = 0 WHERE last_login < '2026-01-01';",
  "datasets": [{ "id": "d1", "setup": "CREATE TABLE users ...", "check": "SELECT * FROM users" }]
}
```

Each SQL result lists every statement that ran (`sql`, `columns`, `rows`, `rows_changed`), then what
`check` returned.

Both take an optional `time_limit_seconds` (default 2, at most 10) and a `label` that is only
logged.

| `status`  | Meaning                                                                         |
| --------- | ------------------------------------------------------------------------------- |
| `ok`      | Every case or dataset ran; each carries its own `output` or `error`.            |
| `error`   | It couldn't run, a script raised, or the stack ran out (keeps what came first). |
| `timeout` | The time limit ran out; `results` and `stdout` hold what came first.            |
| `crashed` | The sandbox died or broke the protocol.                                         |

Invalid requests get `400`, a bad token `401`, and a full pool `503` with `Retry-After`. Every limit
lives in `src/config.ts`.

## What Python can import

CPython 3.14 (Pyodide 314) with its standard library, and nothing else: there is no pip and no
third-party package, so no `numpy`, `pandas` or `sortedcontainers`.

- **Works:** everything interview code reaches for, such as `collections`, `heapq`, `bisect`,
  `itertools`, `functools`, `math`, `re`, `string`, `typing`, `dataclasses`, `random`, `statistics`,
  `fractions`, `decimal`, `operator`, `copy`, `datetime`, `json`, `hashlib` and `sqlite3` (SQLite
  3.39).
- **Missing:** `tkinter`, `turtle`, `curses`, `readline`, `dbm`, `pwd`, `grp`, `resource`, `syslog`,
  `venv`, `ensurepip`, `idlelib` and the Windows-only modules.
- **Import, then fail when used:** threads (`threading` can't start one), processes (`subprocess`,
  `multiprocessing`), the network (`socket`, `urllib`), time zones (`zoneinfo` has no data) and
  input (`input()`, `sys.stdin`).
- Files can be written and read in an in-memory filesystem that starts empty and is gone after the
  run; the host's files are out of reach.
- There is one CPU. `time.sleep` works and counts toward the time limit.

## Configuration

| Variable                | Default  |                                                            |
| ----------------------- | -------- | ---------------------------------------------------------- |
| `RUNNER_TOKEN`          | required | Shared secret, at least 32 characters.                     |
| `RUNNER_TOKEN_PREVIOUS` | unset    | Also accepted, so the token can be rotated with no outage. |
| `POOL_SIZE`             | `2`      | Sandboxes kept ready, and how many runs happen at once.    |
| `PORT`                  | `8080`   |                                                            |
| `HOST`                  | `::`     | IPv6 and IPv4. Use `0.0.0.0` where there is no IPv6.       |

Plan about 250 MB idle for two sandboxes, and up to 1 GB per sandbox under a hostile run, plus up to
60 MB of stack that the 1 GB doesn't count.

On Linux each sandbox runs with no stack limit, which needs the container's hard stack limit to be
unlimited, as it is by default in Docker. Where it isn't, no sandbox starts: `prlimit` logs why and
`/health` never answers 200.

## Security model

- The boundary is Deno's permission system around WebAssembly. On Linux, `prlimit` also caps each
  sandbox's total memory.
- Python 3.14 can't see WebAssembly's stack, so deep recursion in C code (freeing a very long linked
  list, a recursive `__str__`) runs until the stack is gone. On Linux each sandbox gets 60 MB, room
  for chains of 100,000 links; past that the run ends with an `error` that says so.
- Run it on a private network with nothing else in the container. It holds no secrets beyond its
  token.
- Code can make its own sandbox report anything, its printed text included, but that only fakes its
  own outputs: keep expected answers and hidden cases on your side.
- CPU is shared, so a hostile run can slow its neighbours until its own time limit stops it.

## License

[Apache 2.0](LICENSE)
