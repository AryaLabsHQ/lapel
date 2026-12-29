import type { BenchmarkReport, LimitResult } from "./benchmark.ts"
import { modes } from "./benchmark.ts"

const signed = (value: number, unit: string) => `${value > 0 ? "+" : ""}${value}${unit}`
const kilobytes = (bytes: number) => `${(bytes / 1000).toFixed(1)} kB`

function table(rows: readonly (readonly string[])[]) {
  const widths = rows.reduce<number[]>(
    (widths, row) => row.map((cell, index) => Math.max(widths[index] ?? 0, cell.length)),
    [],
  )
  return rows.map((row) =>
    row
      .map((cell, index) =>
        index ? cell.padStart(widths[index] ?? 0) : cell.padEnd(widths[index] ?? 0),
      )
      .join("  ")
      .trimEnd(),
  )
}

const amount = (value: number, unit: LimitResult["unit"]) =>
  unit === "bytes" ? kilobytes(value) : unit === "percent" ? `${value}%` : `${value} ms`

export function describeBenchmark(report: BenchmarkReport) {
  const { baseline, scenarios, limits, rounds, load, cpus } = report
  const lines: string[] = []
  if (load > cpus && (rounds.cold || rounds.warm))
    lines.push(`This machine is busy (load ${load} on ${cpus} cores), so times vary more.`, "")
  if (baseline)
    lines.push(
      `Compared with ${baseline.kind === "ref" ? `${baseline.ref} (${baseline.commit.slice(0, 12)})` : `version ${baseline.version}`}`,
      "",
    )
  for (const scenario of scenarios) {
    const { current, baseline: before, percent } = scenario.startup
    lines.push(
      `${scenario.name}  ${scenario.id}`,
      `  startup  ${kilobytes(current.bytes)}  ${kilobytes(current.gzip)} gzip${
        before && percent !== undefined
          ? `, was ${kilobytes(before.gzip)} (${signed(percent, "%")})`
          : ""
      }`,
    )
    for (const mode of modes) {
      const measured = scenario[mode]
      if (!measured) continue
      const { current, baseline: before, change } = measured
      const heading = [`${mode}, ${rounds[mode]} opens`, "median", "p90"]
      const rows = Object.entries(current).map(([name, { median, p90 }]) => {
        const old = before?.[name]
        const difference = change?.[name]
        return [
          `  ${name}`,
          `${median} ms`,
          `${p90} ms`,
          ...(before
            ? [
                old ? `${old.median} ms` : "",
                old ? `${old.p90} ms` : "",
                difference ? signed(difference.percent, "%") : "",
              ]
            : []),
        ]
      })
      lines.push(
        ...table([[...heading, ...(before ? ["was", "p90", "change"] : [])], ...rows]).map(
          (line) => `  ${line}`,
        ),
      )
    }
    lines.push("")
  }
  for (const { scenario, limit, unit, allowed, actual, ok } of limits)
    lines.push(
      `${ok ? "within" : "over  "}  ${scenario} ${limit}  ${amount(actual, unit)} of ${amount(allowed, unit)}`,
    )
  return lines.join("\n").trimEnd()
}
