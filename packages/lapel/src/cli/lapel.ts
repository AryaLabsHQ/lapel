#!/usr/bin/env bun
import { warmReport } from "./warm.ts"

const args = process.argv.slice(2)
const cached = await warmReport(args)
if (cached) {
  if (!cached.ok) process.exitCode = 1
  console.log(JSON.stringify(cached))
} else {
  const { run } = await import("./main.ts")
  run(args)
}
