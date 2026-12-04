"""Runs one job inside the sandbox: `run` reports each result through `emit_result` and what a
script prints through `emit_output`, both as they happen, then returns the outcome as JSON.

`run_python` loads the solution once and runs each case: a call of its function, of a method on a
new instance of its class, or a sequence of calls on one instance of its class. Module-level state
carries over between the cases of one run. Trees and linked lists cross over as LeetCode writes
them. `run_python_script` runs the file top to bottom. `run_sql` runs the script on a fresh
database per dataset. There is no input to read. Nothing here judges.
"""

import collections
import contextlib
import io
import json
import re
import sqlite3
import sys
import time
import traceback
import types

SOLUTION_FILE = "solution.py"
# JSON numbers reach JavaScript as doubles, which hold integers exactly only up to here.
MAX_SAFE_INT = 2**53 - 1
# A list of trees or linked lists, and the one each item is.
EACH = {"binary_trees": "binary_tree", "linked_lists": "linked_list"}
COMMENTS = re.compile(r"--[^\n]*|/\*.*?\*/", re.DOTALL)
CUT_NOTE = "\n[output cut off]"
NO_INPUT = "input() is not available here: write the values into the code instead"


def run(job_json, emit_result, emit_output):
    job = json.loads(job_json)
    if job["language"] == "sql":
        return run_sql(job, emit_result)
    if "cases" in job:
        return run_python(job, emit_result)
    return run_python_script(job, emit_output)


class ListNode:
    """LeetCode's linked list node, there for the solution as on LeetCode."""

    def __init__(self, val=0, next=None):
        self.val = val
        self.next = next


class TreeNode:
    """LeetCode's binary tree node, there for the solution as on LeetCode."""

    def __init__(self, val=0, left=None, right=None):
        self.val = val
        self.left = left
        self.right = right


def run_python_script(job, emit_output):
    printed = CappedText(job["limits"]["stdout_chars"], emit_output)
    # The file is the __main__ module, as when Python runs it, so unittest and pickle find it.
    main = types.ModuleType("__main__")
    main.__file__ = SOLUTION_FILE
    main.ListNode, main.TreeNode = ListNode, TreeNode
    sys.modules["__main__"] = main
    try:
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(printed):
            exec(compile(job["code"], SOLUTION_FILE, "exec"), main.__dict__)
    except SystemExit as error:
        if error.code not in (None, 0):
            return outcome("error", describe(error))
    except BaseException as error:
        return outcome("error", describe(error))
    return outcome("ok")


def run_python(job, emit):
    if job["limits"]["recursion"]:
        sys.setrecursionlimit(job["limits"]["recursion"])
    namespace = {"__name__": "solution", "ListNode": ListNode, "TreeNode": TreeNode}
    designed = "calls" in job["cases"][0]
    try:
        exec(compile(job["code"], SOLUTION_FILE, "exec"), namespace)
        target, problem = entry_point(namespace, job["entry"], designed)
    except BaseException as error:  # SystemExit and the like are the solution's errors too
        return outcome("error", describe(error))
    if problem:
        return outcome("error", problem)
    emptied = {"output": None, "stdout": ""}
    if "report_args" in job:
        emptied["args_after"] = None
    for case in job["cases"]:
        if designed:
            result = run_calls(target, case, job["limits"])
        else:
            result = run_case(target, case, job, namespace)
        emit(fitted(result, job["limits"], emptied))
    return outcome("ok")


def entry_point(namespace, entry, designed):
    """What each case calls: the function, the method on a new instance, or, for `calls`, the
    class; or why the code has none. Looking a method up can run the solution's code."""
    name, _, method = entry.partition(".")
    found = namespace.get(name)
    if not (method or designed):
        if callable(found):
            return found, None
        return None, f"the code defines no function named {name!r}"
    if not isinstance(found, type):
        return None, f"the code defines no class named {name!r}"
    if not method:
        return found, None
    if not callable(getattr(found, method, None)):
        return None, f"the class {name!r} has no method named {method!r}"
    return lambda *args: getattr(found(), method)(*args), None


def run_case(function, case, job, namespace):
    """One call: the arguments made by `types`, then what it returned, and any `report_args`, made
    JSON the same way. Only the call is timed; an error outside it says where it happened."""
    value_types = job.get("types") or {}
    arg_types = value_types.get("args") or ["json"] * len(case["args"])
    reported = job.get("report_args")
    parts = []
    printed = CappedText(job["limits"]["stdout_chars"], parts.append)
    output, args_after, error, duration, where = None, None, None, 0.0, "arguments"
    try:
        args = [to_python(value, kind, namespace) for value, kind in zip(case["args"], arg_types)]
        where = None
        start = time.perf_counter()
        try:
            with contextlib.redirect_stdout(printed):
                returned = function(*args)
        finally:
            duration = time.perf_counter() - start
        where = "output"
        output = to_json(returned, value_types.get("output", "json"))
        if reported:
            where = "args_after"
            args_after = [to_json(args[index], arg_types[index]) for index in reported]
    except BaseException as raised:
        error = f"{where}: {describe(raised)}" if where else describe(raised)
    if error is None:
        error = json_problem(output, job["limits"])
    if error is None and reported:
        for value in args_after:
            if problem := json_problem(value, job["limits"]):
                error = f"args_after: {problem}"
                break
    result = {
        "id": case["id"],
        "output": None if error else output,
        "error": error,
        "stdout": "".join(parts),
        "duration_seconds": round(duration, 6),
    }
    if reported:
        result["args_after"] = None if error else args_after
    return result


def run_calls(cls, case, limits):
    """A design problem's case: the class built from `init`, then each call on it. The first call
    that raises, or returns what JSON can't hold, ends the case and is named in its error."""
    parts = []
    printed = CappedText(limits["stdout_chars"], parts.append)
    outputs, error, where = [], None, "init"
    start = time.perf_counter()
    try:
        with contextlib.redirect_stdout(printed):
            instance = cls(*case.get("init", []))
            for number, (method, args) in enumerate(case["calls"], start=1):
                where = f"call {number} ({method})"
                returned = getattr(instance, method)(*args)
                error = json_problem(returned, limits)
                if error:
                    break
                # A copy, so a later call that changes the returned object can't change this one.
                outputs.append(json.loads(json.dumps(returned)))
    except BaseException as raised:
        error = describe(raised)
    return {
        "id": case["id"],
        "output": outputs,
        "error": f"{where}: {error}" if error else None,
        "stdout": "".join(parts),
        "duration_seconds": round(time.perf_counter() - start, 6),
    }


def to_python(value, kind, namespace):
    """An argument as the solution takes it. Nodes are made with the solution's own ListNode or
    TreeNode when it defines one, given only a value, so LeetCode's older one-argument nodes work."""
    if kind in EACH:
        return [to_python(item, EACH[kind], namespace) for item in value]
    if kind == "linked_list":
        head = None
        for val in reversed(value):
            node = namespace["ListNode"](val)
            node.next = head
            head = node
        return head
    if kind == "binary_tree":
        return build_tree(value, namespace["TreeNode"])
    return value


def build_tree(values, make):
    """A tree from LeetCode's level-order list: each node's left and right in turn, null for none."""
    if not values or values[0] is None:
        return None
    root = make(values[0])
    parents = collections.deque([root])
    index = 1
    while parents and index < len(values):
        parent = parents.popleft()
        for side in ("left", "right"):
            if index < len(values) and values[index] is not None:
                child = make(values[index])
                setattr(parent, side, child)
                parents.append(child)
            index += 1
    return root


def to_json(value, kind):
    """A value the solution returned or changed, as JSON: a list for a linked list, LeetCode's
    level-order list for a tree."""
    if kind in EACH:
        if not isinstance(value, (list, tuple)):
            raise TypeError(f"expected a list, got {type(value).__name__}")
        return [to_json(item, EACH[kind]) for item in value]
    if kind == "linked_list":
        return list_values(value)
    if kind == "binary_tree":
        return tree_values(value)
    return value


def list_values(head):
    if head is not None and not hasattr(head, "next"):
        raise TypeError(f"expected a ListNode or None, got {type(head).__name__}")
    values, seen, node = [], set(), head
    while node is not None:
        if id(node) in seen:
            raise ValueError("the linked list loops back on itself")
        seen.add(id(node))
        values.append(node.val)
        node = node.next
    return values


def tree_values(root):
    if root is not None and not hasattr(root, "left"):
        raise TypeError(f"expected a TreeNode or None, got {type(root).__name__}")
    values, seen, queue = [], set(), collections.deque([root])
    while queue:
        node = queue.popleft()
        if node is None:
            values.append(None)
            continue
        if id(node) in seen:
            raise ValueError("the tree reaches the same node twice")
        seen.add(id(node))
        values.append(node.val)
        queue.extend((node.left, node.right))
    while values and values[-1] is None:
        values.pop()
    return values


def run_sql(job, emit):
    statements = split_statements(job["code"])
    if not statements:
        return outcome("error", "the code holds no SQL statements")
    for dataset in job["datasets"]:
        result = run_dataset(statements, dataset, job["limits"])
        emit(fitted(result, job["limits"], {"statements": [], "check": None}))
    return outcome("ok")


def run_dataset(statements, dataset, limits):
    start = time.perf_counter()
    with contextlib.closing(sqlite3.connect(":memory:", autocommit=True)) as db:
        ran, check, error = run_script(db, statements, dataset, limits)
    return {
        "id": dataset["id"],
        "statements": ran,
        "check": check,
        "error": error,
        "duration_seconds": round(time.perf_counter() - start, 6),
    }


def run_script(db, statements, dataset, limits):
    """Setup, the statements, then the check: what ran, what the check read, and what stopped it."""
    ran = []
    try:
        db.executescript(dataset["setup"])
    except Exception as error:
        return ran, None, f"the dataset's setup failed: {describe(error)}"
    for number, sql in enumerate(statements, start=1):
        try:
            cursor = db.execute(sql)
            rows = read_rows(cursor, limits)
        except Exception as error:  # MemoryError included: every error here is the statement's
            return ran, None, f"statement {number}: {describe(error)}"
        ran.append({"sql": sql, **rows, "rows_changed": max(cursor.rowcount, 0)})
    if not dataset.get("check"):
        return ran, None, None
    try:
        return ran, read_rows(db.execute(dataset["check"]), limits), None
    except Exception as error:
        return ran, None, f"the check query failed: {describe(error)}"


def read_rows(cursor, limits):
    columns = [column[0] for column in cursor.description or []]
    rows = [list(row) for row in cursor.fetchmany(limits["rows"] + 1)]
    if len(rows) > limits["rows"]:
        raise ValueError(f"returned more than {limits['rows']} rows")
    problem = json_problem(rows, limits)
    if problem:
        raise ValueError(problem)
    return {"columns": columns, "rows": rows}


def split_statements(script):
    """The script's statements in order, cut wherever SQLite sees a complete statement."""
    pieces, start = [], 0
    for end, char in enumerate(script):
        if char == ";" and sqlite3.complete_statement(script[start : end + 1]):
            pieces.append(script[start : end + 1].strip())
            start = end + 1
    pieces.append(script[start:].strip())
    return [piece for piece in pieces if COMMENTS.sub("", piece).strip(" \t\r\n;")]


def json_problem(value, limits):
    """Why the value can't go back as JSON, or None when it can."""
    try:
        json.dumps(value, allow_nan=False)
        return shape_problem(value, limits["depth"])
    except Exception as error:
        return f"returned a value that is not plain JSON data: {describe(error)}"


def shape_problem(value, max_depth):
    """What the runner can't take in JSON data: an integer it would change, or lists and dicts
    nested deeper than it checks. Level by level, so the recursion limit has no say."""
    level, depth = [(value,)], 0  # the value, as the one item of a container around it
    while level:
        if depth > max_depth:
            return f"returned a value nested more than {max_depth} levels deep"
        inner = []
        for container in level:
            for item in container.values() if isinstance(container, dict) else container:
                if isinstance(item, int):
                    if not -MAX_SAFE_INT <= item <= MAX_SAFE_INT:
                        return f"returned an integer beyond ±{MAX_SAFE_INT}; return it as a string"
                elif isinstance(item, (list, tuple, dict)):
                    inner.append(item)
        level, depth = inner, depth + 1
    return None


def fitted(result, limits, emptied):
    """The result as JSON, or, past the size limit, the result with `emptied` and an error."""
    text = json.dumps(result)  # ASCII, so its length is its size in bytes
    if len(text) > limits["result_bytes"]:
        error = f"the result is larger than {limits['result_bytes']} bytes of JSON"
        text = json.dumps({**result, **emptied, "error": error})
    return text


def describe(error):
    """`Type: message`, with the line of the solution it came from when there is one."""
    try:
        message = error.msg if isinstance(error, SyntaxError) else str(error)
    except Exception:  # a solution's own exception class can break its __str__
        message = ""
    text = f"{type(error).__name__}: {message}" if message else type(error).__name__
    # walk_tb, not extract_tb, which reads source lines per frame: seconds at 100k frames.
    line = None
    for frame, number in traceback.walk_tb(error.__traceback__):
        if frame.f_code.co_filename == SOLUTION_FILE:
            line = number
    if isinstance(error, SyntaxError) and error.filename == SOLUTION_FILE:
        line = error.lineno
    return f"{text} (line {line})" if line else text


def outcome(status, error=None):
    return json.dumps({"status": status, "error": error})


class CappedText(io.TextIOBase):
    """Printed text, handed to `keep` piece by piece up to a limit, then a note that it was cut."""

    def __init__(self, limit, keep):
        self.limit = limit
        self.keep = keep
        self.size = 0
        self.cut = False

    def write(self, text):
        if not isinstance(text, str):
            raise TypeError(f"write() argument must be str, not {type(text).__name__}")
        kept = text[: max(self.limit - self.size, 0)]
        if kept:
            self.keep(kept)
            self.size += len(kept)
        if len(kept) < len(text) and not self.cut:
            self.cut = True
            self.keep(CUT_NOTE)
        return len(text)


class NoInput(io.RawIOBase):
    """Standard input with nothing behind it: every read says so."""

    def readable(self):
        return True

    def readinto(self, buffer):
        raise EOFError(NO_INPUT)


sys.stdin = io.TextIOWrapper(io.BufferedReader(NoInput()))
