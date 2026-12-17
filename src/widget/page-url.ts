// FR-34: the page address is kept without its query string and fragment, which can hold data
// the support team should not see (session ids, tokens, emails). Parameters listed in
// card.pageQueryParams are kept.
export function cleanPageUrl(url: string | undefined, allowedParams: readonly string[]): string | undefined {
  if (!url) return undefined
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  const kept = new URLSearchParams()
  for (const [key, value] of parsed.searchParams) if (allowedParams.includes(key)) kept.append(key, value)
  const query = kept.toString()
  return `${parsed.origin}${parsed.pathname}${query ? `?${query}` : ''}`
}
