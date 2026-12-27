import * as Browser from "@lapeljs/core/browser"
import * as Chrome from "@lapeljs/core/chrome"

export const Reader = Chrome.ContentScript("Reader", {
  entry: import.meta.url,
  injection: "automatic",
  world: "isolated",
  matches: ["https://fixture.test/*"],
  runAt: "document_end",
})

export default Reader.implement({
  uses: { navigation: Browser.navigation },
  run: ({ navigation }) => {
    const { dataset } = document.documentElement
    dataset.events = ""
    return navigation.watch({
      intent: () => {
        dataset.events += `intent:${location.pathname} `
      },
      before: () => {
        dataset.events += `before:${location.pathname} `
      },
      after: (url) => {
        dataset.events += `after:${new URL(url).pathname} `
      },
    })
  },
})
