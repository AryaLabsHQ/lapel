#!/usr/bin/env bun
import { run } from "./main.ts"

run(["create", ...process.argv.slice(2)])
