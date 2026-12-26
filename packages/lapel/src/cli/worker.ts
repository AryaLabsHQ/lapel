// A timeout owned by a parent disappears when that parent exits. Stop even a
// worker blocked in a project import or kept alive by a leaked project timer.
export function watchParent() {
  const disconnected = () => process.exit(1)
  process.once("disconnect", disconnected)
  if (!process.connected) disconnected()
  return {
    [Symbol.dispose]() {
      // Let the event loop finish naturally while retaining disconnect handling.
      process.channel?.unref()
    },
  }
}
