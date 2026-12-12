import { fork } from "node:child_process"
import { fileURLToPath } from "node:url"
import { Data, Effect } from "effect"
import { until } from "./Connected.js"
import type { Event } from "./WorkerWorkflows.js"
import type { Command } from "./worker.js"

class WorkerFailed extends Data.TaggedError("WorkerFailed")<{ readonly detail: unknown }> {}

export const worker = (table: string, command: Omit<Command, "table">) =>
  Effect.acquireRelease(
    Effect.try({
      try: () =>
        fork(
          fileURLToPath(new URL("./worker.ts", import.meta.url)),
          [JSON.stringify({ table, ...command })],
          {
            execArgv: ["--import", "tsx"],
            stdio: ["ignore", "ignore", "pipe", "ipc"],
          },
        ),
      catch: (detail) => new WorkerFailed({ detail }),
    }).pipe(
      Effect.map((child) => {
        const events: Event[] = []
        let stderr = ""
        child.on("message", (message) => {
          events.push(message as Event)
        })
        child.stderr?.on("data", (data: Buffer) => {
          stderr += data.toString()
        })
        child.on("error", (detail) => {
          events.push({ name: "error", value: detail })
        })
        const exited = new Promise<NodeJS.Signals | null>((resolve) => {
          child.once("exit", (code, signal) => {
            if (code !== null) events.push({ name: "exit", value: { code, stderr } })
            resolve(signal)
          })
          child.once("close", (_code, signal) => resolve(signal))
        })
        return { child, events, exited }
      }),
    ),
    ({ child, exited }) =>
      Effect.gen(function* () {
        yield* Effect.sync(() => child.kill("SIGKILL"))
        yield* Effect.promise(() => exited).pipe(Effect.timeout("5 seconds"), Effect.orDie)
      }),
  ).pipe(
    Effect.map(({ child, events, exited }) => ({
      pid: child.pid,
      events,
      wait: (name: string, alternate?: string) =>
        until(
          Effect.sync(() =>
            events.find((event) => [name, alternate, "done", "error", "exit"].includes(event.name)),
          ),
          (event) => !!event,
          25_000,
        ).pipe(
          Effect.mapError(
            (detail) =>
              new WorkerFailed({ detail: { waitingFor: name, command, events, cause: detail } }),
          ),
          Effect.flatMap((event) =>
            event && (event.name === name || event.name === alternate)
              ? Effect.succeed(event)
              : Effect.fail(new WorkerFailed({ detail: event?.value })),
          ),
        ),
      release: (name: string) =>
        Effect.try({
          try: () => {
            child.send(name)
          },
          catch: (detail) => new WorkerFailed({ detail }),
        }),
      kill: Effect.gen(function* () {
        yield* Effect.sync(() => child.kill("SIGKILL"))
        return yield* Effect.promise(() => exited).pipe(Effect.timeout("5 seconds"), Effect.orDie)
      }),
    })),
  )
