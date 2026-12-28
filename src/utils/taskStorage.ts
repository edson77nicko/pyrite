import type { TaskItem, TaskSettings, TaskPriorityOption, TaskBoard } from '../types/tasks'

const TASKS_STORAGE_KEY = 'pyrite_vault_tasks'
const TASK_SETTINGS_STORAGE_KEY = 'pyrite_vault_task_settings'

export interface VaultTasksDocument {
  version: 1
  tasks: TaskItem[]
  settings: TaskSettings
  updatedAt: number
}

export const DEFAULT_PRIORITIES: TaskPriorityOption[] = [
  { id: 'urgent', label: 'Urgente', color: '#ef4444', icon: 'Flame' },
  { id: 'high', label: 'Alta', color: '#f97316', icon: 'AlertCircle' },
  { id: 'medium', label: 'Média', color: '#eab308', icon: 'Flag' },
  { id: 'low', label: 'Baixa', color: '#14b8a6', icon: 'Zap' },
  { id: 'none', label: 'Sem prioridade', color: '#71717a', icon: 'Minus' }
]

export const DEFAULT_BOARDS: TaskBoard[] = [
  { id: 'default', name: 'Geral', icon: 'CheckCircle2', createdAt: Date.now() }
]

export const DEFAULT_TASK_SETTINGS: TaskSettings = {
  statusIndicatorStyle: 'circle',
  statuses: [
    { id: 'inbox', name: 'Inbox', color: '#71717a', group: 'todo' },
    { id: 'in_progress', name: 'Em Andamento', color: '#f59e0b', group: 'in_progress' },
    { id: 'scheduled', name: 'Agendado', color: '#8b5cf6', group: 'todo' },
    { id: 'review', name: 'Revisão', color: '#d97706', group: 'in_progress' },
    { id: 'completed', name: 'Concluído', color: '#10b981', isCompleted: true, group: 'done' }
  ],
  priorities: DEFAULT_PRIORITIES,
  properties: [
    { id: 'prop_status', name: 'Status', type: 'status' },
    { id: 'prop_priority', name: 'Prioridade', type: 'priority' },
    { id: 'prop_deadline', name: 'Prazo', type: 'date' },
    { id: 'prop_context', name: 'Nota', type: 'context' },
    { id: 'prop_tags', name: 'Rótulos', type: 'text' }
  ],
  boards: DEFAULT_BOARDS
}

const todayStr = new Date().toISOString().slice(0, 10)
const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)

export const INITIAL_TASKS: TaskItem[] = [
  {
    id: 'task_1',
    title: 'First task',
    completed: false,
    statusId: 'inbox',
    priority: 'medium',
    date: tomorrow,
    deadline: todayStr,
    contextNoteId: 'note-welcome',
    contextNoteTitle: 'Bem-vindo ao Pyrite',
    tags: [],
    description: '### Objetivos desta tarefa\n- [ ] Levantar requisitos principais\n- [ ] Conectar com a nota de contexto vinculada\n- [ ] Definir entregáveis da semana\n\nEssa tarefa foi estruturada com suporte a propriedades e vinculação de notas locais.',
    createdAt: Date.now() - 3600000 * 5,
    updatedAt: Date.now()
  },
  {
    id: 'task_2',
    title: 'Estruturar pipeline de conhecimento',
    completed: false,
    statusId: 'in_progress',
    priority: 'high',
    date: todayStr,
    deadline: tomorrow,
    contextNoteId: 'note-knowledge-graph',
    contextNoteTitle: 'Grafos de Conhecimento',
    tags: [],
    description: 'Revisar conexões e organizar o mapa de links bidirecionais entre os tópicos centrais.',
    createdAt: Date.now() - 3600000 * 12,
    updatedAt: Date.now()
  },
  {
    id: 'task_3',
    title: 'Análise de arquitetura local-first',
    completed: false,
    statusId: 'scheduled',
    priority: 'urgent',
    date: tomorrow,
    deadline: tomorrow,
    contextNoteId: 'note-obsidian-re',
    contextNoteTitle: 'Arquitetura do Obsidian',
    tags: [],
    description: 'Avaliar integridade do sistema de arquivos e tempo de inicialização dos vaults.',
    createdAt: Date.now() - 3600000 * 24,
    updatedAt: Date.now()
  },
  {
    id: 'task_4',
    title: 'Revisar checklist e métricas de conversão',
    completed: true,
    statusId: 'completed',
    priority: 'low',
    date: todayStr,
    deadline: todayStr,
    contextNoteId: 'note-quiz-checklist',
    contextNoteTitle: 'Checklist do Quiz',
    tags: [],
    description: 'Métricas analisadas e aprovadas para o fechamento do ciclo.',
    createdAt: Date.now() - 3600000 * 48,
    updatedAt: Date.now()
  }
]

// In-memory cache per vault so independent saves of tasks or settings always persist a complete document to <vault>/.pyrite/tasks.json
const cachedTasksByVault = new Map<string, TaskItem[]>()
const cachedSettingsByVault = new Map<string, TaskSettings>()

function normalizeCacheKey(vaultKey: string): string {
  return (vaultKey || 'default').trim().toLowerCase()
}

function isElectronVaultPath(vaultKey?: string | null): vaultKey is string {
  return Boolean(
    vaultKey &&
    vaultKey !== 'default' &&
    typeof window !== 'undefined' &&
    window.electronAPI?.isElectron &&
    window.electronAPI.readVaultData &&
    window.electronAPI.writeVaultData
  )
}

export function sanitizeTaskSettings(parsed: any): TaskSettings {
  if (!parsed || typeof parsed !== 'object') return DEFAULT_TASK_SETTINGS

  const sanitizeProps = (props: any[]) =>
    props.map(p => {
      if (p.id === 'prop_context' && (p.name === 'Contexto' || p.name === 'Contexto (Nota)')) {
        return { ...p, name: 'Nota' }
      }
      if (p.id === 'prop_tags' && (p.name === 'Tags' || p.name === 'Tag')) {
        return { ...p, name: 'Rótulos' }
      }
      return p
    })

  const rawProps = Array.isArray(parsed.properties) && parsed.properties.length > 0 ? parsed.properties : DEFAULT_TASK_SETTINGS.properties
  const sanitizedProperties = sanitizeProps(rawProps)

  const sanitizedBoards = (Array.isArray(parsed.boards) && parsed.boards.length > 0 ? parsed.boards : DEFAULT_TASK_SETTINGS.boards).map(
    (b: TaskBoard) => ({
      ...b,
      properties: b.properties ? sanitizeProps(b.properties) : undefined
    })
  )

  return {
    statuses: Array.isArray(parsed.statuses) && parsed.statuses.length > 0 ? parsed.statuses : DEFAULT_TASK_SETTINGS.statuses,
    priorities: Array.isArray(parsed.priorities) && parsed.priorities.length > 0 ? parsed.priorities : DEFAULT_TASK_SETTINGS.priorities,
    properties: sanitizedProperties,
    boards: sanitizedBoards,
    boardProperties: parsed.boardProperties && typeof parsed.boardProperties === 'object' ? parsed.boardProperties : undefined,
    statusIndicatorStyle: parsed.statusIndicatorStyle,
    titleColumnName: parsed.titleColumnName,
    savedLabels: Array.isArray(parsed.savedLabels) ? parsed.savedLabels : undefined,
    boardLabels: parsed.boardLabels && typeof parsed.boardLabels === 'object' ? parsed.boardLabels : undefined
  }
}

function persistVaultTasksToDisk(vaultPath: string, tasks: TaskItem[], settings: TaskSettings): void {
  if (!isElectronVaultPath(vaultPath)) return
  const payload: VaultTasksDocument = {
    version: 1,
    tasks,
    settings,
    updatedAt: Date.now()
  }
  window.electronAPI!.writeVaultData!(vaultPath, 'tasks', payload).catch(err => {
    console.warn('[TaskStorage] Falha ao gravar .pyrite/tasks.json:', err)
  })
}

export function loadTasks(vaultKey = 'default'): TaskItem[] {
  const norm = normalizeCacheKey(vaultKey)
  if (cachedTasksByVault.has(norm)) {
    return cachedTasksByVault.get(norm)!
  }
  try {
    const key = `${TASKS_STORAGE_KEY}_${vaultKey}`
    const saved = localStorage.getItem(key)
    if (saved) {
      const parsed = JSON.parse(saved)
      if (Array.isArray(parsed)) {
        cachedTasksByVault.set(norm, parsed)
        return parsed
      }
    }
  } catch (err) {
    console.warn('[TaskStorage] Erro ao carregar tarefas:', err)
  }
  // Se for o modo web padrão (sem cofre físico) e nunca foi iniciado, cria as tarefas iniciais de demonstração
  if (vaultKey === 'default') {
    return INITIAL_TASKS
  }
  return []
}

export function saveTasks(tasks: TaskItem[], vaultKey = 'default'): void {
  const norm = normalizeCacheKey(vaultKey)
  cachedTasksByVault.set(norm, tasks)
  try {
    const key = `${TASKS_STORAGE_KEY}_${vaultKey}`
    localStorage.setItem(key, JSON.stringify(tasks))
  } catch (err) {
    console.warn('[TaskStorage] Erro ao salvar tarefas no cache local:', err)
  }
  if (isElectronVaultPath(vaultKey)) {
    const currentSettings = cachedSettingsByVault.get(norm) || loadTaskSettings(vaultKey)
    persistVaultTasksToDisk(vaultKey, tasks, currentSettings)
  }
}

export function loadTaskSettings(vaultKey = 'default'): TaskSettings {
  const norm = normalizeCacheKey(vaultKey)
  if (cachedSettingsByVault.has(norm)) {
    return cachedSettingsByVault.get(norm)!
  }
  try {
    const key = `${TASK_SETTINGS_STORAGE_KEY}_${vaultKey}`
    const saved = localStorage.getItem(key)
    if (saved) {
      const parsed = JSON.parse(saved)
      if (parsed) {
        const sanitized = sanitizeTaskSettings(parsed)
        cachedSettingsByVault.set(norm, sanitized)
        return sanitized
      }
    }
  } catch (err) {
    console.warn('[TaskStorage] Erro ao carregar configurações de tarefas:', err)
  }
  return DEFAULT_TASK_SETTINGS
}

export function saveTaskSettings(settings: TaskSettings, vaultKey = 'default'): void {
  const norm = normalizeCacheKey(vaultKey)
  cachedSettingsByVault.set(norm, settings)
  try {
    const key = `${TASK_SETTINGS_STORAGE_KEY}_${vaultKey}`
    localStorage.setItem(key, JSON.stringify(settings))
  } catch (err) {
    console.warn('[TaskStorage] Erro ao salvar configurações de tarefas no cache local:', err)
  }
  if (isElectronVaultPath(vaultKey)) {
    const currentTasks = cachedTasksByVault.get(norm) || loadTasks(vaultKey)
    persistVaultTasksToDisk(vaultKey, currentTasks, settings)
  }
}

export function saveTasksAndSettings(tasks: TaskItem[], settings: TaskSettings, vaultKey = 'default'): void {
  const norm = normalizeCacheKey(vaultKey)
  cachedTasksByVault.set(norm, tasks)
  cachedSettingsByVault.set(norm, settings)
  try {
    localStorage.setItem(`${TASKS_STORAGE_KEY}_${vaultKey}`, JSON.stringify(tasks))
    localStorage.setItem(`${TASK_SETTINGS_STORAGE_KEY}_${vaultKey}`, JSON.stringify(settings))
  } catch (err) {
    console.warn('[TaskStorage] Erro ao salvar tarefas/configurações no cache local:', err)
  }
  if (isElectronVaultPath(vaultKey)) {
    persistVaultTasksToDisk(vaultKey, tasks, settings)
  }
}

/**
 * Hidrata tarefas e configurações de tarefas diretamente de `<cofre>/.pyrite/tasks.json`.
 * Se o arquivo ainda não existir no disco, migra automaticamente dados legados do localStorage
 * daquele caminho de cofre para o disco (sem vazar dados de outros cofres).
 */
export async function hydrateTasksForVault(vaultPath: string): Promise<{ tasks: TaskItem[]; settings: TaskSettings }> {
  const norm = normalizeCacheKey(vaultPath)

  if (!isElectronVaultPath(vaultPath)) {
    const tasks = loadTasks(vaultPath)
    const settings = loadTaskSettings(vaultPath)
    return { tasks, settings }
  }

  try {
    const diskDoc = await window.electronAPI!.readVaultData!<VaultTasksDocument>(vaultPath, 'tasks')
    if (diskDoc && typeof diskDoc === 'object' && (Array.isArray(diskDoc.tasks) || diskDoc.settings)) {
      const tasks = Array.isArray(diskDoc.tasks) ? diskDoc.tasks : []
      const settings = sanitizeTaskSettings(diskDoc.settings)
      cachedTasksByVault.set(norm, tasks)
      cachedSettingsByVault.set(norm, settings)
      try {
        localStorage.setItem(`${TASKS_STORAGE_KEY}_${vaultPath}`, JSON.stringify(tasks))
        localStorage.setItem(`${TASK_SETTINGS_STORAGE_KEY}_${vaultPath}`, JSON.stringify(settings))
      } catch {}
      return { tasks, settings }
    }
  } catch (err) {
    console.warn('[TaskStorage] Falha ao ler .pyrite/tasks.json do disco:', err)
  }

  // Sem arquivo no disco: verificar se há dados legados no localStorage para ESTE caminho exato de cofre
  let legacyTasksRaw: string | null = null
  let legacySettingsRaw: string | null = null
  try {
    legacyTasksRaw = localStorage.getItem(`${TASKS_STORAGE_KEY}_${vaultPath}`)
    legacySettingsRaw = localStorage.getItem(`${TASK_SETTINGS_STORAGE_KEY}_${vaultPath}`)
  } catch {}

  const hasLegacyData = Boolean(legacyTasksRaw || legacySettingsRaw)
  let tasks: TaskItem[] = []
  let settings: TaskSettings = DEFAULT_TASK_SETTINGS

  if (legacyTasksRaw) {
    try {
      const parsed = JSON.parse(legacyTasksRaw)
      if (Array.isArray(parsed)) tasks = parsed
    } catch {}
  }

  if (legacySettingsRaw) {
    try {
      const parsed = JSON.parse(legacySettingsRaw)
      if (parsed) settings = sanitizeTaskSettings(parsed)
    } catch {}
  }

  // Migrar pool de rótulos legados do localStorage apenas se este cofre já possuía dados legados
  if (hasLegacyData) {
    const mergedBoardLabels: Record<string, string[]> = { ...(settings.boardLabels || {}) }
    const boardIds = new Set<string>(['default', ...(settings.boards || []).map(b => b.id)])
    for (const boardId of boardIds) {
      try {
        const rawLabels = localStorage.getItem(`pyrite_task_board_labels_${boardId}`)
        if (rawLabels) {
          const parsedLabels = JSON.parse(rawLabels)
          if (Array.isArray(parsedLabels) && parsedLabels.length > 0) {
            const combined = new Set<string>(mergedBoardLabels[boardId] || [])
            for (const l of parsedLabels) {
              if (typeof l === 'string' && l.trim()) combined.add(l.trim())
            }
            mergedBoardLabels[boardId] = Array.from(combined).sort((a, b) =>
              a.localeCompare(b, 'pt-BR', { sensitivity: 'base' })
            )
          }
        }
      } catch {}
    }
    if (Object.keys(mergedBoardLabels).length > 0) {
      settings = { ...settings, boardLabels: mergedBoardLabels }
    }
  }

  cachedTasksByVault.set(norm, tasks)
  cachedSettingsByVault.set(norm, settings)

  // Se havia dados legados para este cofre, persistir imediatamente no disco (.pyrite/tasks.json)
  if (hasLegacyData) {
    persistVaultTasksToDisk(vaultPath, tasks, settings)
  }

  return { tasks, settings }
}
