/**
 * Make user text safe to embed in a PostgREST filter string such as
 * `.or(\`title.ilike.%${q}%\`)`. Commas, parentheses and dots-with-operators
 * would otherwise let the text add its own filter conditions, and `%`/`*`
 * are wildcards. Keeps letters, digits, spaces and common punctuation.
 */
export function sanitizeFilterText(input: string, maxLength = 100): string {
  return input
    .slice(0, maxLength)
    .replace(/[,()%*\\"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
