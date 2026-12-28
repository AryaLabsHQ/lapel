# Diagnose Chrome extension errors

A case can reach the expected UI and still fail if Chrome reports an error from the extension. Look for `browserError` in the case’s [failure entry](diagnostics.md). For example, this fragment points to an unhandled rejection from a background task.

```json
{
  "category": "browser",
  "browserError": { "context": "worker", "kind": "rejection" }
}
```

For `worker`, check startup and background event handlers. For `popup`, check the toolbar bubble. For `page`, check the extension’s content scripts or the extension document running in a tab, including a popup preview. A reported step tells you when Lapel noticed the error. Asynchronous work can start several steps earlier. Use the receipt’s rerun command and inspect that context locally for the cause.

Lapel records the first uncaught exception, unhandled rejection, `console.error` call or failed `console.assert` it observes in the extension’s execution context. A handled domain error can still satisfy an expected failure assertion. Logging it with `console.error` also triggers the browser check. Warnings, ordinary fixture scripts and other extensions do not trigger it. The diagnostic omits arguments, messages, stacks, URLs and extension IDs.

## Coverage

The Chrome browser and toolbar drivers, including the legacy `chrome` layer, listen through the Chrome DevTools Protocol. They leave the packaged extension unchanged. A fresh profile can report a worker startup error on its first case. A toolbar test in a running development profile observes its test window and skips earlier console history.

Observation ends with the case. Chrome may miss a short-lived target or omit the execution context of an error. A passing test covers the events Lapel could attribute during the run. Firefox and Safari do not provide this check.
