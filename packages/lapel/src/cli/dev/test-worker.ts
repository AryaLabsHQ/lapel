import { join } from "node:path"
import { Schema } from "effect"
import type { Inspection } from "../check.ts"
import { validateResources } from "../protocol.ts"
import { invalidCatalog, receipt } from "../tests.ts"
import { type Command, sessionError } from "./ipc.ts"

function spawn() {
  const ready = Promise.withResolvers<boolean>()
  const replies: unknown[] = []
  let started = false
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(import.meta.dir, "../test-worker.ts"), "--standby"],
    {
      cwd: import.meta.dir,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ipc(message) {
        if (!started && message === "ready") {
          started = true
          ready.resolve(true)
        } else replies.push(message)
      },
    },
  )
  const stop = () => child.kill("SIGKILL")
  const startup = setTimeout(stop, 30_000)
  child.exited.then(() => ready.resolve(false))
  ready.promise.then(() => clearTimeout(startup))
  return { child, ready: ready.promise, replies, stop }
}

type Worker = ReturnType<typeof spawn>
type TestCommand = Extract<Command, { type: "test" }>

// Keep one unused process per accepted project. Its replacement starts while
// the selected process runs, but no process can ever handle two requests.
export class TestWorkers {
  private idle: Worker | undefined
  private active: Worker | undefined

  constructor(
    private readonly entry: string,
    private readonly outdir: string,
  ) {}

  prime(graph: Inspection | null) {
    if (!graph?.tests.some(({ layer }) => layer !== "chrome") || this.idle) return
    try {
      this.idle = spawn()
    } catch {
      // Standby is optional. A failure before dispatch can use the normal CLI.
    }
  }

  async run(command: TestCommand, graph: Inspection, current: () => boolean) {
    const { id, layer } = command
    const { entry, outdir } = this
    const { tests, nodes, revision } = graph
    validateResources(nodes, tests)
    const selection = { entry, id, layer, revision }
    const count = tests.filter((test) => test.id === id && test.layer === layer).length
    if (!count) return receipt(selection, [])
    const worker = this.idle
    if (!worker) return null
    this.idle = undefined
    this.active = worker
    const deadline = setTimeout(worker.stop, 30_000)
    try {
      const ready = await worker.ready
      if (!current()) throw sessionError("STALE", "The project changed while preparing the test.")
      if (!ready || worker.child.exitCode !== null || worker.child.signalCode !== null) return null
      // Nothing can fall back to a repeat after this point, even on a lost reply.
      worker.child.send({ entry, outdir, revision, tests, id, layer })
      this.prime(graph)
      const code = await worker.child.exited
      if (code !== 0 || worker.replies.length !== 1) throw invalidCatalog()
      const [results] = worker.replies
      if (results === "stale")
        throw sessionError("STALE", "The test catalog or source changed before execution.")
      if (!Schema.is(Schema.Array(Schema.Boolean))(results) || results.length !== count)
        throw invalidCatalog()
      return { ...receipt(selection, results), stale: !current() }
    } finally {
      clearTimeout(deadline)
      worker.stop()
      await worker.child.exited
      this.active = undefined
    }
  }

  async close() {
    const { idle, active } = this
    this.idle = undefined
    idle?.stop()
    active?.stop()
    await Promise.all([idle?.child.exited, active?.child.exited])
  }
}
