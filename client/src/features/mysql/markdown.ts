/** AI 回答的轻量 Markdown 解析：只用于渲染，不输出原始 HTML，避免 XSS */

export interface InlineSegment {
  text: string
  bold?: boolean
  italic?: boolean
  code?: boolean
  link?: string
}

export type TableAlign = 'left' | 'center' | 'right'

export type MarkdownBlock =
  | { kind: 'paragraph'; segments: InlineSegment[] }
  | { kind: 'heading'; level: number; segments: InlineSegment[] }
  | { kind: 'list'; ordered: boolean; start: number; items: InlineSegment[][] }
  | { kind: 'table'; header: InlineSegment[][]; rows: InlineSegment[][][]; align: TableAlign[] }
  | { kind: 'quote'; segments: InlineSegment[] }
  | { kind: 'hr' }
  | { kind: 'sql'; content: string }
  | { kind: 'code'; content: string }

const HEADING = /^(#{1,6})\s+(.*)$/
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const LIST_ITEM = /^(\s*)([-*+]|\d+\.)\s+(.*)$/
const QUOTE = /^\s*>\s?/
const FENCE = /^```([\w-]*)\s*$/

function parseAlign(cell: string): TableAlign {
  const value = cell.trim()
  if (value.startsWith(':') && value.endsWith(':')) return 'center'
  if (value.endsWith(':')) return 'right'
  return 'left'
}

function splitTableRow(line: string): string[] {
  let text = line.trim()
  if (text.startsWith('|')) text = text.slice(1)
  if (text.endsWith('|')) text = text.slice(0, -1)
  return text.split('|').map(cell => cell.trim())
}

function isTableSeparator(line: string): boolean {
  if (!line.includes('|')) return false
  const cells = splitTableRow(line)
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell))
}

/** 行内格式：`code`、**粗体**、*斜体*、[链接](https://...) */
export function parseInline(text: string, depth = 0): InlineSegment[] {
  const segments: InlineSegment[] = []
  let buffer = ''
  let index = 0

  const flush = () => {
    if (buffer) {
      segments.push({ text: buffer })
      buffer = ''
    }
  }

  while (index < text.length) {
    const char = text[index]

    if (char === '`') {
      const end = text.indexOf('`', index + 1)
      if (end > index) {
        flush()
        segments.push({ text: text.slice(index + 1, end), code: true })
        index = end + 1
        continue
      }
    }

    if (char === '[') {
      const close = text.indexOf('](', index + 1)
      const end = close >= 0 ? text.indexOf(')', close + 2) : -1
      if (close > index && end > close) {
        const label = text.slice(index + 1, close)
        const url = text.slice(close + 2, end).trim()
        if (label && /^https?:\/\//i.test(url)) {
          flush()
          segments.push({ text: label, link: url })
          index = end + 1
          continue
        }
      }
    }

    if (depth < 2 && (char === '*' || char === '_')) {
      const double = text[index + 1] === char
      const marker = double ? char + char : char
      const prev = text[index - 1] || ''

      // 避免把 admin_id、max_allowed_packet 之类的标识符当作斜体
      if (!double && char === '_') {
        buffer += char
        index += 1
        continue
      }
      if (!double && /[A-Za-z0-9]/.test(prev)) {
        buffer += char
        index += 1
        continue
      }
      if (double && char === '_' && /[A-Za-z0-9]/.test(prev)) {
        buffer += char
        index += 1
        continue
      }

      const end = text.indexOf(marker, index + marker.length)
      if (end > index + marker.length) {
        const inner = text.slice(index + marker.length, end)
        const after = text[end + marker.length] || ''
        const safeEnd = !(double && char === '_' && /[A-Za-z0-9]/.test(after))
        if (inner && !inner.includes('\n') && safeEnd) {
          flush()
          const innerSegments = parseInline(inner, depth + 1)
          for (const segment of innerSegments) {
            segments.push(double ? { ...segment, bold: true } : { ...segment, italic: true })
          }
          index = end + marker.length
          continue
        }
      }
    }

    buffer += char
    index += 1
  }

  flush()
  return segments
}

/** 把模型输出拆成标题、段落、列表、表格、引用、分割线与代码块 */
export function parseMarkdown(text: string): MarkdownBlock[] {
  const source = String(text || '').replace(/\r\n?/g, '\n')
  // 流式输出时可能还没有结束围栏，先补一个便于渲染
  const fenceCount = (source.match(/```/g) || []).length
  const normalized = fenceCount % 2 === 1 ? source + '\n```' : source
  const lines = normalized.split('\n')
  const blocks: MarkdownBlock[] = []
  let paragraph: string[] = []
  let index = 0

  const flushParagraph = () => {
    const content = paragraph.join('\n').trim()
    paragraph = []
    if (content) blocks.push({ kind: 'paragraph', segments: parseInline(content) })
  }

  while (index < lines.length) {
    const line = lines[index]

    if (!line.trim()) {
      flushParagraph()
      index += 1
      continue
    }

    const fence = line.trim().match(FENCE)
    if (fence) {
      flushParagraph()
      const lang = fence[1].toLowerCase()
      const contentLines: string[] = []
      index += 1
      while (index < lines.length && !lines[index].trim().startsWith('```')) {
        contentLines.push(lines[index])
        index += 1
      }
      if (index < lines.length) index += 1
      const content = contentLines.join('\n').replace(/\n+$/, '')
      blocks.push(lang === 'sql' || lang === 'mysql' ? { kind: 'sql', content } : { kind: 'code', content })
      continue
    }

    const heading = line.match(HEADING)
    if (heading) {
      flushParagraph()
      blocks.push({
        kind: 'heading',
        level: heading[1].length,
        segments: parseInline(heading[2].trim()),
      })
      index += 1
      continue
    }

    if (HR.test(line)) {
      flushParagraph()
      blocks.push({ kind: 'hr' })
      index += 1
      continue
    }

    if (index + 1 < lines.length && line.includes('|') && isTableSeparator(lines[index + 1])) {
      flushParagraph()
      const header = splitTableRow(line)
      const align = splitTableRow(lines[index + 1]).map(parseAlign)
      const rows: InlineSegment[][][] = []
      index += 2
      while (index < lines.length && lines[index].trim() && lines[index].includes('|')) {
        const cells = splitTableRow(lines[index])
        rows.push(header.map((_, cellIndex) => parseInline(cells[cellIndex] ?? '')))
        index += 1
      }
      blocks.push({
        kind: 'table',
        header: header.map(parseInline),
        rows,
        align,
      })
      continue
    }

    if (QUOTE.test(line)) {
      flushParagraph()
      const quoteLines: string[] = []
      while (index < lines.length && QUOTE.test(lines[index])) {
        quoteLines.push(lines[index].replace(QUOTE, ''))
        index += 1
      }
      blocks.push({ kind: 'quote', segments: parseInline(quoteLines.join('\n').trim()) })
      continue
    }

    const listStart = line.match(LIST_ITEM)
    if (listStart) {
      flushParagraph()
      const baseIndent = listStart[1].length
      const ordered = /^\d+\.$/.test(listStart[2])
      const start = ordered ? Number(listStart[2].slice(0, -1)) || 1 : 1
      const items: InlineSegment[][] = []
      let current: string[] = []

      const flushItem = () => {
        const content = current.join('\n').trim()
        current = []
        if (content) items.push(parseInline(content))
      }

      while (index < lines.length) {
        const item = lines[index].match(LIST_ITEM)
        const sameLevel = item && item[1].length <= baseIndent + 1 && /^\d+\.$/.test(item[2]) === ordered
        if (sameLevel) {
          flushItem()
          current = [item[3]]
          index += 1
          continue
        }
        if (!lines[index].trim()) {
          let next = index + 1
          while (next < lines.length && !lines[next].trim()) next += 1
          const nextItem = next < lines.length ? lines[next].match(LIST_ITEM) : null
          if (next < lines.length && (nextItem || /^\s+/.test(lines[next]))) {
            index += 1
            continue
          }
          break
        }
        if (/^\s+/.test(lines[index])) {
          current.push(lines[index].trim())
          index += 1
          continue
        }
        break
      }

      flushItem()
      if (items.length) blocks.push({ kind: 'list', ordered, start, items })
      continue
    }

    paragraph.push(line)
    index += 1
  }

  flushParagraph()
  return blocks
}