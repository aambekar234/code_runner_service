/**
 * One sandbox: loads Pyodide, runs one job and exits. The runner starts it with every Deno
 * permission off except reading Pyodide's files and the harness (`../sandbox.ts`), so this code,
 * and the solution with it, has no network, environment, files or programs.
 *
 * It writes one JSON line per message: `ready` once Pyodide has loaded, then reads the job from
 * stdin until the runner closes it, then writes a `result` per case or dataset, or an `output`
 * per piece a script prints, and `done`.
 */

import { loadPyodide } from "pyodide";
import type { SandboxMessage } from "../contract.ts";

/** Recursion too deep in C code overflows the stack and kills Pyodide (see `sandboxStackMb`). */
const STACK_OVERFLOW =
  "RecursionError: the code nested or recursed deeper than the sandbox's stack allows";

const pyodide = await loadPyodide({
  stdin: () => { // the harness replaces sys.stdin; reads below it fail too
    throw new Error("there is no input");
  },
  stdout: () => {}, // the harness keeps what the solution prints; anything else is dropped
  stderr: () => {},
});
pyodide.runPython(await Deno.readTextFile(new URL("./harness.py", import.meta.url)));
send({ type: "ready" });

const job = await new Response(Deno.stdin.readable).text();
let outcome: string;
try {
  outcome = pyodide.globals.get("run")(
    job,
    // The harness hands each result over as JSON already.
    (result: string) => console.log(`{"type":"result","result":${result}}`),
    (text: string) => send({ type: "output", text }),
  );
} catch (error) {
  if (!stackOverflow(error)) throw error;
  outcome = JSON.stringify({ status: "error", error: STACK_OVERFLOW });
}
send({ type: "done", ...JSON.parse(outcome) });

/** Pyodide's fatal error when the stack ran out; Pyodide can't run anything after it. */
function stackOverflow(error: unknown): boolean {
  return error instanceof RangeError && error.message.includes("call stack") &&
    (error as { pyodide_fatal_error?: boolean }).pyodide_fatal_error === true;
}

function send(message: SandboxMessage): void {
  console.log(JSON.stringify(message));
}
