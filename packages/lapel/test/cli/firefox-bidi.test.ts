import { expect, test } from "bun:test"
import { connect } from "../../src/cli/firefox/bidi.ts"

test("BiDi correlates concurrent commands and aborts on a lost install reply without replay", async () => {
  const methods: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return
      return new Response(null, { status: 400 })
    },
    websocket: {
      message(socket, message) {
        const { id, method } = JSON.parse(String(message))
        methods.push(method)
        switch (method) {
          case "session.status":
            socket.send(JSON.stringify({ type: "event", method: "log.entryAdded", params: {} }))
            socket.send(JSON.stringify({ type: "success", id, result: { ready: true } }))
            socket.send(JSON.stringify({ type: "success", id: id - 1, result: { contexts: [] } }))
            break
          case "script.evaluate":
            socket.send(
              JSON.stringify({
                type: "success",
                id,
                result: { type: "exception", exceptionDetails: { text: "Fixture unavailable" } },
              }),
            )
            break
          case "webExtension.install":
            socket.close()
            break
        }
      },
    },
  })
  try {
    const browser = await connect(`ws://127.0.0.1:${server.port}/session`)
    try {
      expect(
        await Promise.all([
          browser.send("browsingContext.getTree"),
          browser.send("session.status"),
        ]),
      ).toEqual([{ contexts: [] }, { ready: true }])
      await expect(browser.evaluate("tab", "1")).rejects.toThrow("Fixture unavailable")
      const lost = await Promise.allSettled([
        browser.send("browsingContext.getTree"),
        browser.send("webExtension.install"),
      ])
      expect(lost.map((item) => item.status)).toEqual(["rejected", "rejected"])
      await browser.closed
      await expect(browser.send("session.status")).rejects.toThrow("disconnected")
      expect(methods).toEqual([
        "browsingContext.getTree",
        "session.status",
        "script.evaluate",
        "browsingContext.getTree",
        "webExtension.install",
      ])
    } finally {
      browser.close()
    }
  } finally {
    await server.stop(true)
  }
})
