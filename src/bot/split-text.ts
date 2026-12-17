// FR-33: long texts are split into Telegram-sized parts, at a line break or a space where
// possible, never inside a character made of two UTF-16 units (an emoji).
export function splitText(text: string, max: number): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > max) {
    let cut = max
    const code = rest.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut-- // a high surrogate: keep the pair together
    const window = rest.slice(0, cut)
    const newline = window.lastIndexOf('\n')
    const space = window.lastIndexOf(' ')
    const at = newline > max / 2 ? newline + 1 : space > max / 2 ? space + 1 : cut
    parts.push(rest.slice(0, at).trimEnd())
    rest = rest.slice(at)
  }
  if (rest.trim()) parts.push(rest)
  return parts
}
