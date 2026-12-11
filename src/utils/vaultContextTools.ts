import type { Note } from '../types'

export type ExecutionQueueStatus = 'pending' | 'running' | 'done' | 'error'

export interface ExecutionQueueStep {
  id: string
  label: string
  detail?: string
  status: ExecutionQueueStatus
}

export interface VaultToolCall {
  tool: 'list_folders' | 'read_folder' | 'read_note' | 'search_notes'
  folder?: string
  parent?: string
  title?: string
  query?: string
  recursive?: boolean
}

export function normalizeFolderPath(folder?: string | null): string {
  const cleaned = (folder || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/{2,}/g, '/')
    .trim()
  return cleaned || 'Início'
}

export function stripAccents(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
}

export function isNoteInFolderTree(noteFolder: string | undefined, rootFolder: string): boolean {
  const nf = normalizeFolderPath(noteFolder)
  const rf = normalizeFolderPath(rootFolder)
  if (rf.toLowerCase() === 'início' || rf.toLowerCase() === 'inicio') {
    return nf.toLowerCase() === 'início' || nf.toLowerCase() === 'inicio'
  }
  const nfLower = nf.toLowerCase()
  const rfLower = rf.toLowerCase()
  return nfLower === rfLower || nfLower.startsWith(`${rfLower}/`)
}

export function getAllKnownFolders(
  allNotes: Note[],
  extraFolders: string[] = []
): { folder: string; count: number }[] {
  const map = new Map<string, number>()

  for (const rawFolder of extraFolders) {
    const f = normalizeFolderPath(rawFolder)
    if (!map.has(f)) map.set(f, 0)
  }

  for (const n of allNotes) {
    const f = normalizeFolderPath(n.folder)
    map.set(f, (map.get(f) || 0) + 1)
  }

  return Array.from(map.entries())
    .map(([folder, count]) => ({ folder, count }))
    .sort((a, b) => a.folder.localeCompare(b.folder))
}

/**
 * Resolves a folder requested by the AI against existing vault folders
 * so we never accidentally create duplicate folders (e.g. "Maria" when "Clientes/Maria" already exists).
 */
export function resolveExistingVaultFolder(
  requestedFolder: string | undefined,
  allNotes: Note[],
  extraFolders: string[] = [],
  preferredRootFolder?: string | null,
  fallbackFolder = 'Início'
): string {
  const candidate = normalizeFolderPath(requestedFolder)
  if (!requestedFolder || !requestedFolder.trim()) {
    return normalizeFolderPath(preferredRootFolder || fallbackFolder)
  }

  const known = getAllKnownFolders(allNotes, extraFolders).map(f => f.folder)
  const candLower = candidate.toLowerCase()
  const candNorm = stripAccents(candLower)

  // 1. Exact match (case-insensitive)
  const exact = known.find(f => f.toLowerCase() === candLower)
  if (exact) return exact

  // 2. Exact match (accent-insensitive)
  const accentExact = known.find(f => stripAccents(f.toLowerCase()) === candNorm)
  if (accentExact) return accentExact

  // Helper to match within a candidate pool of folders
  const matchInPool = (pool: string[]): string | undefined => {
    // Suffix path match: e.g. requested "Clientes/Maria" matches "Comercial/Clientes/Maria"
    const suffixMatch = pool.find(f => {
      const fNorm = stripAccents(f.toLowerCase())
      return fNorm.endsWith(`/${candNorm}`)
    })
    if (suffixMatch) return suffixMatch

    // Leaf segment exact match (accent-insensitive): e.g. requested "Maria Silva" matches "Comercial/Clientes/Maria Silva"
    const candLeaf = candNorm.split('/').pop() || candNorm
    const leafMatches = pool.filter(f => {
      const fLeaf = stripAccents(f.toLowerCase()).split('/').pop() || ''
      return fLeaf === candLeaf
    })
    if (leafMatches.length === 1) return leafMatches[0]
    if (leafMatches.length > 1) {
      // Prefer shortest or one matching preferredRootFolder
      return leafMatches.sort((a, b) => a.length - b.length)[0]
    }

    // Token subset match on leaf segment when candidate has meaningful words (e.g., "Cliente Maria Silva" -> "Maria Silva")
    const candTokens = candLeaf
      .split(/[\s_-]+/)
      .filter(t => t.length >= 3 && !['cliente', 'clientes', 'pasta', 'projeto', 'projetos'].includes(t))
    if (candTokens.length > 0) {
      const tokenMatches = pool.filter(f => {
        const fLeaf = stripAccents(f.toLowerCase()).split('/').pop() || ''
        return candTokens.every(tok => fLeaf.includes(tok))
      })
      if (tokenMatches.length === 1) return tokenMatches[0]
    }

    return undefined
  }

  // 3. Prioritize folders inside preferredRootFolder if active
  if (preferredRootFolder && normalizeFolderPath(preferredRootFolder).toLowerCase() !== 'início') {
    const scopedPool = known.filter(f => isNoteInFolderTree(f, preferredRootFolder))
    const scopedMatch = matchInPool(scopedPool)
    if (scopedMatch) return scopedMatch
  }

  // 4. Search across all known vault folders
  const globalMatch = matchInPool(known)
  if (globalMatch) return globalMatch

  // 5. If candidate is a single-level name and preferredRootFolder is set (and not already prefixed),
  // keep it under preferredRootFolder? Only if it doesn't already look like a root folder.
  return candidate
}

/**
 * Builds a rich, recursive context summary of a selected folder and ALL of its subfolders.
 */
export function buildFolderTreeContextSummary(
  rootFolder: string,
  allNotes: Note[],
  extraFolders: string[] = [],
  maxTotalChars = 28000
): string {
  const normalizedRoot = normalizeFolderPath(rootFolder)
  const matchingNotes = allNotes.filter(n => isNoteInFolderTree(n.folder, normalizedRoot))
  const allKnown = getAllKnownFolders(allNotes, extraFolders)
  const matchingFolders = allKnown.filter(f => isNoteInFolderTree(f.folder, normalizedRoot))

  // Group notes by exact folder path
  const notesByFolder = new Map<string, Note[]>()
  for (const f of matchingFolders) {
    notesByFolder.set(f.folder, [])
  }
  for (const n of matchingNotes) {
    const nf = normalizeFolderPath(n.folder)
    if (!notesByFolder.has(nf)) notesByFolder.set(nf, [])
    notesByFolder.get(nf)!.push(n)
  }

  const sortedFolders = Array.from(notesByFolder.keys()).sort((a, b) => a.localeCompare(b))

  let out = `\n### 📁 PASTA EM CONTEXTO (COM TODAS AS SUBPASTAS): "${normalizedRoot}"\n`
  out += `Total: ${sortedFolders.length} ${sortedFolders.length === 1 ? 'pasta' : 'pastas/subpastas'} e ${matchingNotes.length} ${matchingNotes.length === 1 ? 'nota' : 'notas'}.\n\n`
  out += `ESTRUTURA DE PASTAS E ARQUIVOS (use estes caminhos EXATOS no campo "Pasta:" ao salvar!):\n`

  for (const fPath of sortedFolders) {
    const folderNotes = notesByFolder.get(fPath) || []
    const titlesList = folderNotes.length > 0
      ? folderNotes.map(n => `[[${n.title}]]`).join(', ')
      : '(pasta vazia)'
    out += `- 📁 \`${fPath}\`: ${titlesList}\n`
  }

  out += `\nCONTEÚDO DAS NOTAS ENCONTRADAS NA ÁRVORE "${normalizedRoot}":\n`
  let charBudget = maxTotalChars
  let omittedCount = 0

  for (const fPath of sortedFolders) {
    const folderNotes = notesByFolder.get(fPath) || []
    for (const fn of folderNotes) {
      if (charBudget <= 300) {
        omittedCount++
        continue
      }
      const perNoteLimit = Math.min(4500, charBudget)
      const rawContent = fn.content || '(nota vazia)'
      const truncated = rawContent.length > perNoteLimit
      const snippet = rawContent.slice(0, perNoteLimit)
      charBudget -= snippet.length
      out += `\n--- NOTA: [[${fn.title}]] | Pasta exata: "${fPath}" | Tags: ${fn.tags?.join(', ') || 'nenhuma'} ---\n`
      out += snippet
      if (truncated) {
        out += `\n... [conteúdo truncado; use <<<VAULT_TOOL>>> {"tool":"read_note","title":"${fn.title}","folder":"${fPath}"} para ler integralmente]`
      }
      out += `\n`
    }
  }

  if (omittedCount > 0) {
    out += `\n⚠️ (${omittedCount} notas adicionais desta árvore não couberam no resumo inicial. Use <<<VAULT_TOOL>>> {"tool":"read_note", ...} ou {"tool":"read_folder", ...} para lê-las sob demanda.)\n`
  }

  out += `\n---\n`
  return out
}

export function parseTaskQueueBlock(text: string): {
  steps: ExecutionQueueStep[]
  cleanText: string
} {
  if (!text) return { steps: [], cleanText: '' }
  const steps: ExecutionQueueStep[] = []
  const regex = /<<<(?:TASK_QUEUE|task_queue)>>>([\s\S]*?)(?:<<<(?:END_TASK_QUEUE|end_task_queue)>>>|$)/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim())
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.steps) ? parsed.steps : []
      arr.forEach((item: any, idx: number) => {
        if (!item) return
        const label = typeof item === 'string' ? item : String(item.label || item.title || '').trim()
        if (!label) return
        steps.push({
          id: String(item.id || `q_${Date.now()}_${idx}`),
          label,
          detail: typeof item === 'object' ? item.detail : undefined,
          status: (typeof item === 'object' && ['pending', 'running', 'done', 'error'].includes(item.status))
            ? item.status
            : 'pending'
        })
      })
    } catch {}
  }

  const cleanText = text
    .replace(/<<<(?:TASK_QUEUE|task_queue)>>>[\s\S]*?(?:<<<(?:END_TASK_QUEUE|end_task_queue)>>>|$)/gi, '')
    .trim()

  return { steps, cleanText }
}

export function parseVaultToolCalls(text: string): {
  calls: VaultToolCall[]
  cleanText: string
} {
  if (!text) return { calls: [], cleanText: '' }
  const calls: VaultToolCall[] = []
  const regex = /<<<(?:VAULT_TOOL|vault_tool)>>>([\s\S]*?)(?:<<<(?:END_VAULT_TOOL|end_vault_tool)>>>|$)/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim())
      const items = Array.isArray(parsed) ? parsed : [parsed]
      for (const item of items) {
        if (item && typeof item === 'object' && item.tool) {
          calls.push({
            tool: item.tool,
            folder: item.folder,
            parent: item.parent,
            title: item.title,
            query: item.query,
            recursive: item.recursive !== false
          })
        }
      }
    } catch {}
  }

  const cleanText = text
    .replace(/<<<(?:VAULT_TOOL|vault_tool)>>>[\s\S]*?(?:<<<(?:END_VAULT_TOOL|end_vault_tool)>>>|$)/gi, '')
    .trim()

  return { calls, cleanText }
}

export function executeVaultTool(
  call: VaultToolCall,
  allNotes: Note[],
  allFolders: string[] = [],
  preferredRoot?: string | null
): { stepLabel: string; detail?: string; output: string } {
  const knownFolders = getAllKnownFolders(allNotes, allFolders)

  if (call.tool === 'list_folders') {
    const parent = call.parent ? resolveExistingVaultFolder(call.parent, allNotes, allFolders, preferredRoot) : null
    const filtered = parent
      ? knownFolders.filter(f => isNoteInFolderTree(f.folder, parent))
      : knownFolders

    const lines = filtered.slice(0, 80).map(f => {
      const titles = allNotes
        .filter(n => normalizeFolderPath(n.folder).toLowerCase() === f.folder.toLowerCase())
        .map(n => `[[${n.title}]]`)
      return `- 📁 "${f.folder}" (${f.count} notas): ${titles.length > 0 ? titles.join(', ') : '(vazia)'}`
    })

    return {
      stepLabel: parent ? `Listando subpastas de "${parent}"` : 'Listando pastas do cofre',
      detail: `${filtered.length} pastas`,
      output: lines.length > 0
        ? `[RESULTADO list_folders]:\n${lines.join('\n')}`
        : `[RESULTADO list_folders]: Nenhuma pasta encontrada${parent ? ` em "${parent}"` : ''}.`
    }
  }

  if (call.tool === 'read_folder') {
    const targetFolder = resolveExistingVaultFolder(call.folder || preferredRoot || 'Início', allNotes, allFolders, preferredRoot)
    const recursive = call.recursive !== false
    const matchedNotes = allNotes.filter(n =>
      recursive
        ? isNoteInFolderTree(n.folder, targetFolder)
        : normalizeFolderPath(n.folder).toLowerCase() === targetFolder.toLowerCase()
    )

    if (matchedNotes.length === 0) {
      return {
        stepLabel: `Visitando pasta "${targetFolder}"`,
        detail: '0 notas',
        output: `[RESULTADO read_folder("${targetFolder}")]: Nenhuma nota encontrada nesta pasta.`
      }
    }

    let budget = 18000
    let text = `[RESULTADO read_folder("${targetFolder}") — ${matchedNotes.length} notas encontradas]:\n`
    for (const n of matchedNotes) {
      if (budget <= 200) {
        text += `\n... (mais notas omitidas por limite de contexto; use read_note para ler uma nota específica)`
        break
      }
      const nf = normalizeFolderPath(n.folder)
      const snippet = (n.content || '').slice(0, Math.min(4500, budget))
      budget -= snippet.length
      text += `\n--- NOTA: [[${n.title}]] | Pasta exata: "${nf}" ---\n${snippet}\n`
    }

    return {
      stepLabel: `Lendo pasta "${targetFolder}"`,
      detail: `${matchedNotes.length} ${matchedNotes.length === 1 ? 'nota' : 'notas'}`,
      output: text
    }
  }

  if (call.tool === 'read_note') {
    const rawTitle = (call.title || '').replace(/[\[\]]/g, '').trim()
    const normTitle = stripAccents(rawTitle.toLowerCase())
    const scopedFolder = call.folder
      ? resolveExistingVaultFolder(call.folder, allNotes, allFolders, preferredRoot)
      : null

    let pool = scopedFolder
      ? allNotes.filter(n => isNoteInFolderTree(n.folder, scopedFolder))
      : allNotes

    if (pool.length === 0) pool = allNotes

    const found =
      pool.find(n => stripAccents(n.title.toLowerCase()) === normTitle) ||
      pool.find(n => stripAccents(n.title.toLowerCase()).includes(normTitle)) ||
      allNotes.find(n => stripAccents(n.title.toLowerCase()) === normTitle) ||
      allNotes.find(n => stripAccents(n.title.toLowerCase()).includes(normTitle))

    if (!found) {
      return {
        stepLabel: `Buscando nota "${rawTitle}"`,
        detail: 'Não encontrada',
        output: `[RESULTADO read_note("${rawTitle}")]: Nota não encontrada no cofre.`
      }
    }

    const nf = normalizeFolderPath(found.folder)
    return {
      stepLabel: `Lendo nota "${found.title}"`,
      detail: nf,
      output: `[RESULTADO read_note("${found.title}") | Pasta exata: "${nf}"]:\n---\n${(found.content || '(vazia)').slice(0, 14000)}\n---`
    }
  }

  if (call.tool === 'search_notes') {
    const q = stripAccents((call.query || '').toLowerCase()).trim()
    const scopedFolder = call.folder
      ? resolveExistingVaultFolder(call.folder, allNotes, allFolders, preferredRoot)
      : null
    const pool = scopedFolder
      ? allNotes.filter(n => isNoteInFolderTree(n.folder, scopedFolder))
      : allNotes

    const matches = pool.filter(n => {
      const titleMatch = stripAccents(n.title.toLowerCase()).includes(q)
      const folderMatch = stripAccents(normalizeFolderPath(n.folder).toLowerCase()).includes(q)
      const tagMatch = (n.tags || []).some(t => stripAccents(t.toLowerCase()).includes(q))
      const contentMatch = stripAccents((n.content || '').toLowerCase()).includes(q)
      return titleMatch || folderMatch || tagMatch || contentMatch
    })

    if (matches.length === 0) {
      return {
        stepLabel: `Pesquisando "${call.query || ''}"`,
        detail: '0 resultados',
        output: `[RESULTADO search_notes("${call.query || ''}")]: Nenhuma nota encontrada.`
      }
    }

    const lines = matches.slice(0, 15).map(n => {
      const nf = normalizeFolderPath(n.folder)
      const preview = (n.content || '').replace(/\s+/g, ' ').slice(0, 220)
      return `- [[${n.title}]] | Pasta exata: "${nf}"\n  Trecho: ${preview}`
    })

    return {
      stepLabel: `Pesquisando "${call.query || ''}"`,
      detail: `${matches.length} ${matches.length === 1 ? 'resultado' : 'resultados'}`,
      output: `[RESULTADO search_notes("${call.query || ''}") — ${matches.length} encontradas]:\n${lines.join('\n')}`
    }
  }

  return {
    stepLabel: `Ferramenta desconhecida (${call.tool})`,
    output: `[ERRO]: Ferramenta "${call.tool}" não reconhecida.`
  }
}
