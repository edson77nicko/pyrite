import { parseMarkdownTable, TABLE_METADATA } from './markdownTable'
import { resolveVaultImageSrc, IMAGE_METADATA, parseImageMetadata, clampImageWidth } from './vaultAssets'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeInlineHtml(raw: string): string {
  // Preserve safe inline <span style="..."> and <mark> tags while escaping other raw HTML
  const tokens: string[] = []
  const placeholderPrefix = '\u0000HTMLTOK'

  const preserved = raw.replace(
    /<(span|mark)(\s+style="[^"]*")?\s*>([\s\S]*?)<\/\1>/gi,
    (_m, tag: string, styleAttr: string | undefined, inner: string) => {
      const idx = tokens.length
      const safeTag = tag.toLowerCase() === 'mark' ? 'mark' : 'span'
      const safeStyle = styleAttr ? styleAttr.replace(/expression\(|javascript:/gi, '') : ''
      tokens.push(`<${safeTag}${safeStyle}>${formatInlineMarkdown(inner)}</${safeTag}>`)
      return `${placeholderPrefix}${idx}\u0000`
    }
  )

  let html = formatInlineMarkdown(preserved)
  html = html.replace(/\u0000HTMLTOK(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] || '')
  return html
}

function formatInlineMarkdown(text: string): string {
  let out = escapeHtml(text)

  // Inline code
  const codeTokens: string[] = []
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => {
    const idx = codeTokens.length
    codeTokens.push(`<code>${code}</code>`)
    return `\u0000CODE${idx}\u0000`
  })

  // Inline images ![alt](src)
  out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, src: string) => {
    const resolved = resolveVaultImageSrc(src)
    return `<img src="${escapeHtml(resolved)}" alt="${alt || 'imagem'}" class="inline-img" />`
  })

  // Standard links [label](url)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, (_m, label: string, url: string) => {
    return `<a href="${url}">${label}</a>`
  })

  // Wikilinks [[Target|Alias]] or [[Target]]
  out = out.replace(/\[\[([^\]]+)\]\]/g, (_m, inner: string) => {
    const parts = inner.split('|')
    const display = (parts[1] || parts[0]).trim()
    return `<span class="wikilink">${display}</span>`
  })

  // Bold, italic, strikethrough, highlight
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  out = out.replace(/==([^=]+)==/g, '<mark>$1</mark>')
  out = out.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>')

  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] || '')
  return out
}

function markdownToPrintableBody(markdown: string): string {
  const lines = (markdown || '').replace(/\r\n?/g, '\n').split('\n')
  const parts: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      i++
      continue
    }

    // Code block ```lang
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim()
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      parts.push(
        `<div class="code-block">${
          lang ? `<div class="code-lang">${escapeHtml(lang)}</div>` : ''
        }<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`
      )
      continue
    }

    // Markdown table
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const tableLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('|') && lines[i].trim().endsWith('|')) {
        tableLines.push(lines[i].trim())
        i++
      }
      if (i < lines.length && TABLE_METADATA.test(lines[i].trim())) {
        tableLines.push(lines[i].trim())
        i++
      }

      if (tableLines.length >= 2) {
        const parsed = parseMarkdownTable(tableLines.join('\n'))
        const ths = parsed.columns
          .map((col, cIdx) => {
            const align = parsed.alignments[cIdx] || 'left'
            const bg = parsed.cellColors?.[`-1:${cIdx}`] || parsed.rowColors?.[-1] || parsed.colColors?.[cIdx]
            const style = `text-align:${align};${bg ? `background-color:${bg};` : ''}`
            return `<th style="${style}">${sanitizeInlineHtml(col)}</th>`
          })
          .join('')

        const trs = parsed.rows
          .map((row, rIdx) => {
            const rowBg = parsed.rowColors?.[rIdx]
            const tds = row
              .map((cell, cIdx) => {
                const align = parsed.alignments[cIdx] || 'left'
                const bg = parsed.cellColors?.[`${rIdx}:${cIdx}`] || rowBg || parsed.colColors?.[cIdx]
                const style = `text-align:${align};${bg ? `background-color:${bg};` : ''}`
                const cellHtml = cell.split('\n').map(sanitizeInlineHtml).join('<br />')
                return `<td style="${style}">${cellHtml}</td>`
              })
              .join('')
            return `<tr>${tds}</tr>`
          })
          .join('')

        parts.push(`<div class="table-wrap"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`)
        continue
      }
    }

    // Standalone image ![alt](src) with optional <!-- pyrite-img:{...} --> metadata
    const imgMatch = trimmed.match(/^!\[(.*?)\]\((.+)\)$/)
    if (imgMatch) {
      const alt = imgMatch[1] || 'imagem'
      const resolvedSrc = resolveVaultImageSrc(imgMatch[2])
      let align: 'left' | 'center' | 'right' = 'center'
      let width = 100
      if (i + 1 < lines.length && IMAGE_METADATA.test(lines[i + 1].trim())) {
        const meta = parseImageMetadata(lines[i + 1])
        if (meta?.align) align = meta.align
        if (meta?.width) width = clampImageWidth(meta.width)
        i++
      }
      parts.push(
        `<figure class="img-block" style="text-align:${align};"><img src="${escapeHtml(resolvedSrc)}" alt="${escapeHtml(alt)}" style="width:${width}%;" /></figure>`
      )
      i++
      continue
    }

    // Ignore stray metadata comments
    if (IMAGE_METADATA.test(trimmed) || TABLE_METADATA.test(trimmed)) {
      i++
      continue
    }

    // Callout > [!TYPE] Title
    if (trimmed.startsWith('> [!')) {
      const match = trimmed.match(/^>\s*\[!([A-Z]+)\]\s*(.*)$/i)
      const type = (match?.[1] || 'NOTE').toUpperCase()
      const calloutTitle = match?.[2]?.trim() || type
      const bodyLines: string[] = []
      i++
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        bodyLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      const cls =
        type === 'TIP' ? 'callout-tip' : type === 'WARNING' || type === 'CAUTION' ? 'callout-warning' : 'callout-note'
      parts.push(
        `<div class="callout ${cls}"><div class="callout-title">${escapeHtml(calloutTitle)}</div><div class="callout-body">${bodyLines
          .map(l => `<p>${sanitizeInlineHtml(l)}</p>`)
          .join('')}</div></div>`
      )
      continue
    }

    // Blockquote
    if (trimmed.startsWith('> ')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('> ') && !lines[i].trim().startsWith('> [!')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      parts.push(`<blockquote>${quoteLines.map(l => `<p>${sanitizeInlineHtml(l)}</p>`).join('')}</blockquote>`)
      continue
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      parts.push('<hr />')
      i++
      continue
    }

    // Ignore empty headings like bare "###"
    if (/^#{1,6}\s*$/.test(trimmed)) {
      i++
      continue
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      const level = headingMatch[1].length
      parts.push(`<h${level}>${sanitizeInlineHtml(headingMatch[2])}</h${level}>`)
      i++
      continue
    }

    // Task list
    if (/^[-*]\s+\[([ xX])\]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^[-*]\s+\[([ xX])\]\s+/.test(lines[i].trim())) {
        const m = lines[i].trim().match(/^[-*]\s+\[([ xX])\]\s+(.*)$/)!
        const checked = m[1].toLowerCase() === 'x'
        items.push(
          `<li class="task-item ${checked ? 'checked' : ''}"><span class="task-box">${
            checked ? '&#10003;' : ''
          }</span><span>${sanitizeInlineHtml(m[2])}</span></li>`
        )
        i++
      }
      parts.push(`<ul class="task-list">${items.join('')}</ul>`)
      continue
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim()) && !/^[-*]\s+\[([ xX])\]\s+/.test(lines[i].trim())) {
        items.push(`<li>${sanitizeInlineHtml(lines[i].trim().replace(/^[-*+]\s+/, ''))}</li>`)
        i++
      }
      parts.push(`<ul>${items.join('')}</ul>`)
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = []
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${sanitizeInlineHtml(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`)
        i++
      }
      parts.push(`<ol>${items.join('')}</ol>`)
      continue
    }

    // Paragraph
    parts.push(`<p>${sanitizeInlineHtml(line)}</p>`)
    i++
  }

  return parts.join('\n')
}

export function buildNotePdfHtml(params: { title: string; content: string; folder?: string }): string {
  const safeTitle = escapeHtml(params.title || 'Documento')
  const bodyHtml = markdownToPrintableBody(params.content || '')

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <title>${safeTitle}</title>
  <style>
    @page {
      size: A4;
      margin: 18mm 16mm 18mm 16mm;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      font-size: 11pt;
      line-height: 1.6;
      color: #18181b;
      background: #ffffff;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .doc-header {
      border-bottom: 1.5px solid #e4e4e7;
      padding-bottom: 12px;
      margin-bottom: 20px;
    }
    .doc-title {
      margin: 0;
      font-size: 22pt;
      line-height: 1.25;
      font-weight: 700;
      color: #09090b;
    }
    .doc-meta {
      margin-top: 6px;
      font-size: 8.5pt;
      color: #71717a;
    }
    h1, h2, h3, h4, h5, h6 {
      color: #09090b;
      margin-top: 18px;
      margin-bottom: 8px;
      line-height: 1.3;
      page-break-after: avoid;
      break-after: avoid;
    }
    h1 { font-size: 17pt; border-bottom: 1px solid #e4e4e7; padding-bottom: 4px; }
    h2 { font-size: 14pt; }
    h3 { font-size: 12pt; }
    p { margin: 0 0 10px 0; }
    ul, ol { margin: 0 0 12px 0; padding-left: 22px; }
    li { margin-bottom: 4px; }
    ul.task-list { list-style: none; padding-left: 2px; }
    li.task-item { display: flex; align-items: flex-start; gap: 8px; }
    li.task-item.checked { color: #71717a; text-decoration: line-through; }
    .task-box {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 14px;
      height: 14px;
      margin-top: 3px;
      border: 1.5px solid #71717a;
      border-radius: 3px;
      font-size: 10px;
      font-weight: 700;
      flex-shrink: 0;
    }
    li.task-item.checked .task-box {
      background: #18181b;
      border-color: #18181b;
      color: #ffffff;
    }
    blockquote {
      margin: 12px 0;
      padding: 6px 14px;
      border-left: 3px solid #d97706;
      background: #fafafa;
      color: #3f3f46;
      font-style: italic;
    }
    blockquote p:last-child { margin-bottom: 0; }
    .callout {
      margin: 14px 0;
      padding: 10px 14px;
      border-radius: 8px;
      border-left: 4px solid #3b82f6;
      background: #eff6ff;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .callout-tip { border-left-color: #10b981; background: #ecfdf5; }
    .callout-warning { border-left-color: #f59e0b; background: #fffbeb; }
    .callout-title { font-weight: 700; font-size: 10pt; margin-bottom: 4px; color: #18181b; }
    .callout-body p:last-child { margin-bottom: 0; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 9.5pt;
      background: #f4f4f5;
      border: 1px solid #e4e4e7;
      border-radius: 4px;
      padding: 1px 4px;
      color: #18181b;
    }
    .code-block {
      margin: 14px 0;
      border: 1px solid #e4e4e7;
      border-radius: 8px;
      background: #fafafa;
      overflow: hidden;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .code-lang {
      font-size: 8pt;
      font-weight: 600;
      text-transform: uppercase;
      color: #71717a;
      background: #f4f4f5;
      padding: 4px 10px;
      border-bottom: 1px solid #e4e4e7;
    }
    .code-block pre {
      margin: 0;
      padding: 10px 12px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .code-block code {
      background: transparent;
      border: none;
      padding: 0;
      font-size: 9pt;
    }
    .table-wrap {
      margin: 14px 0;
      page-break-inside: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 9.5pt;
    }
    th, td {
      border: 1px solid #d4d4d8;
      padding: 6px 8px;
      vertical-align: top;
      word-break: break-word;
    }
    thead th {
      background: #f4f4f5;
      font-weight: 600;
      color: #09090b;
    }
    tr {
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .img-block {
      margin: 14px 0;
      text-align: center;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .img-block img, .inline-img {
      max-width: 100%;
      max-height: 180mm;
      height: auto;
      display: inline-block;
    }
    a { color: #2563eb; text-decoration: underline; }
    .wikilink {
      color: #b45309;
      background: #fef3c7;
      padding: 0 4px;
      border-radius: 3px;
      font-weight: 500;
    }
    mark {
      background: rgba(234, 179, 8, 0.35);
      padding: 0 2px;
      border-radius: 2px;
    }
    hr {
      border: none;
      border-top: 1px solid #e4e4e7;
      margin: 16px 0;
    }
  </style>
</head>
<body>
  <main>
    ${bodyHtml}
  </main>
</body>
</html>`
}

export async function exportNoteAsPdf(params: {
  title: string
  content: string
  folder?: string
}): Promise<{ success: boolean; canceled?: boolean; filePath?: string; error?: string }> {
  const html = buildNotePdfHtml(params)

  if (typeof window !== 'undefined' && window.electronAPI?.isElectron && window.electronAPI.exportNotePdf) {
    return await window.electronAPI.exportNotePdf({
      title: params.title || 'Nota',
      html,
    })
  }

  // Web fallback: open printable window
  const printWin = window.open('', '_blank', 'width=900,height=700')
  if (!printWin) {
    return { success: false, error: 'Não foi possível abrir a janela de impressão.' }
  }
  printWin.document.open()
  printWin.document.write(html)
  printWin.document.close()
  printWin.focus()
  setTimeout(() => {
    printWin.print()
  }, 300)
  return { success: true }
}
