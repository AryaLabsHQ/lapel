import { Fixture } from "@lapeljs/core/testing"

export const journal = Fixture.compose(
  { origins: ["https://journal.example.test"] },
  { storage: { wpm: 180 } },
)

export const essay: Fixture.Page = {
  url: "https://journal.example.test/essays/at-dawn",
  viewport: { width: 820, height: 520 },
  html: `<!doctype html>
    <html lang="en">
    <title>At dawn · Field Journal</title>
    <style>
      body { background: #fcf7e9; color: #142420; margin: 6vw auto; max-width: 32em; padding: 0 24px; font: 18px/1.6 Georgia, serif }
      header { border-bottom: 1px solid; padding-bottom: 10px; font: bold 14px system-ui }
      h1 { font: italic 52px/1 Georgia, serif; margin: 30px 0 20px }
    </style>
    <header>Field Journal</header>
    <article>
      <h1>At dawn</h1>
      <p>For the first hour of the day the water belongs to the birds. On the far bank a heron
      stands in the shallows, one yellow foot just above the silver surface. I unpack my
      notebook slowly. Even the sound of a pencil rolling across the dock carries in this air.</p>
      <p>There is a bend in the river where the willows meet overhead. Last summer I watched
      two children build a raft there. They spent three afternoons testing the knots, and on
      the fourth they sat on the bank and let the raft drift away without them.</p>
      <p>Today I am here to count swallows. It is hard to separate one from the next as they
      slip across the reeds. I draw a line each time a bird clears the old bridge, then start
      a new column when the first train goes by. By seven the page is almost full.</p>
      <p>The heron has moved. I look up in time to see its feet brushing the water as it
      lifts into the light. For a few seconds I forget to count, and when I look back down
      there is a small blue feather caught in the fold of my notebook.</p>
    </article></html>`,
}
