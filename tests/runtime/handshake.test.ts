import { expect, test } from "bun:test"
import { SolverRuntime, type SolverWorker } from "../../lib"
import { SOLVER_RUNTIME_PROTOCOL } from "../../lib/runtime/protocol"
import "../fixtures/runtimeSolvers"

function createWorker(reply: object, terminate: () => void): SolverWorker {
  let receive: (message: unknown) => void
  return {
    onMessage(listener) {
      receive = listener
      return () => {}
    },
    onError: () => () => {},
    postMessage() {
      receive({ solverRuntime: SOLVER_RUNTIME_PROTOCOL, ...reply })
    },
    terminate,
  }
}

test("an invalid handshake uses the configured serial fallback before dispatch", async () => {
  const diagnostics: Error[] = []
  let terminated = 0
  const runtime = new SolverRuntime({
    createWorker: () =>
      createWorker({ type: "ready", names: null }, () => {
        terminated++
      }),
    startupFailure: "serial",
    onDiagnostic: (error) => diagnostics.push(error),
  })
  try {
    const run = () => runtime.executeAsync("SumSolver", { values: [40, 2] })
    expect(await Promise.all([run(), run()])).toEqual([
      { sum: 42, worker: false },
      { sum: 42, worker: false },
    ])
    expect(diagnostics.map((error) => error.message)).toEqual([
      "Invalid solver worker protocol response",
    ])
    expect(terminated).toBe(1)
  } finally {
    await runtime.dispose()
  }
})

test("an unexpected response still rejects when a worker is required", async () => {
  const runtime = new SolverRuntime({
    createWorker: () => createWorker({ type: "output", id: 0 }, () => {}),
    startupFailure: "serial",
    requireWorker: true,
  })
  try {
    await expect(
      runtime.executeAsync("SumSolver", { values: [1] }),
    ).rejects.toThrow("Invalid solver worker protocol response")
  } finally {
    await runtime.dispose()
  }
})

test("an invalid response after dispatch never retries the solver inline", async () => {
  const runtime = new SolverRuntime({
    // A second ready message in place of a job result is a protocol error.
    createWorker: () =>
      createWorker({ type: "ready", names: ["SumSolver"] }, () => {}),
    startupFailure: "serial",
  })
  try {
    await expect(
      runtime.executeAsync("SumSolver", { values: [1] }),
    ).rejects.toThrow("Invalid solver worker protocol response")
  } finally {
    await runtime.dispose()
  }
})
