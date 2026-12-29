/** Isolated scripts share the page's DOM, so attributes show the test what ran and how often. */
export function count(name: string) {
  const marks = document.documentElement.dataset
  marks[name] = String(Number(marks[name] ?? 0) + 1)
}
