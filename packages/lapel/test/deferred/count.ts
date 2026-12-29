/** Shared by the page and its lazy modules. */
export const words = (text: string) => `${text.split(/\s+/).filter(Boolean).length} words`
