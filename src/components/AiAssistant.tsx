import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import type { Note, NoteType, AgentProfileVersion, MultiAgentStoreState } from '../types'
import type {
  AgentSpecialistRole,
  ContextBinding,
  WorkflowDefinition,
  WorkflowNode,
  WorkflowEdge,
  WorkflowNodeKind,
  TeamDefinition,
  TeamMemberNode,
  TeamEdge,
  SquadPipelineStep
} from '../types/agents'
import type { TaskItem, TaskSettings, SubTask, TaskBoard } from '../types/tasks'
import {
  computeWorkflowNextRunISO,
  executeAgentRun,
  executeWorkflowRun,
  executeInterAgentConsultations,
  resolveNoteByIdOrFallback,
  updateAgentProfileWithVersion
} from '../utils/multiAgentEngine'
import { mindMapToMarkdownOutline, parseMindMapDocument, serializeMindMapDocument, isMindMapContent, cleanNodeTitle } from '../utils/mindMapUtils'
import { saveNoteVersion, getNoteVersionById } from '../utils/versionHistoryStorage'
import { getVaultCustomSkills } from '../utils/vaultMetaStorage'
import {
  buildFolderTreeContextSummary,
  executeVaultTool,
  getAllKnownFolders,
  parseTaskQueueBlock,
  parseVaultToolCalls,
  resolveExistingVaultFolder,
  type ExecutionQueueStep
} from '../utils/vaultContextTools'
import { MarkdownRenderer } from './MarkdownRenderer'
import { AiSettingsModal } from './AiSettingsModal'
import { FolderTreePicker } from './FolderTreePicker'
import { AgentIcon } from './AgentIcon'
import { renderDynamicIcon } from './IconPickerPopover'
import {
  Sparkles,
  Bot,
  User,
  X,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  Loader2,
  KeyRound,
  Folder,
  FolderPlus,
  Check,
  Settings,
  PenLine,
  Copy,
  MessageSquare,
  Plus,
  Trash2,
  Pencil,
  Mic,
  Square,
  Search,
  FileText,
  Clock,
  CheckCircle2,
  FilePlus,
  Play,
  Users,
  Zap,
  RotateCcw,
  AlertTriangle
} from 'lucide-react'

export type AgentRuleMode = 'analyst' | 'editor'

export interface NotePatchItem {
  search: string
  replace: string
}

export interface NoteEditAction {
  id: string
  type: 'patch' | 'replace'
  targetNoteId?: string
  targetTitle: string
  targetType: NoteType
  patches: NotePatchItem[]
  replaceContent?: string
  applied: boolean
  appliedAt?: number
  discarded?: boolean
  undone?: boolean
  snapshotId?: string
}

export interface ChatMessage {
  id: string
  sender: 'ai' | 'user'
  text: string
  isActionable?: boolean
  isAudio?: boolean
  proposedEdit?: NoteEditAction
  executionQueue?: ExecutionQueueStep[]
}

export interface AgentSpecialty {
  id: string
  name: string
  shortName: string
  badgeColor: string
  icon: string
  tagline: string
  systemDirective: string
  presets: { label: string; prompt: string }[]
}

export function sanitizeHtmlContent(raw: string): string {
  if (!raw) return ''
  let content = raw.trim()

  // 1. Remove markdown code block fences if present at top
  content = content.replace(/^```(?:html|htm|xml)?\s*\n?/i, '')

  // 2. Locate the real start of the HTML document (strip greetings/explanations before <!DOCTYPE or <html)
  const docTypeIdx = content.search(/<!DOCTYPE\s+html/i)
  const htmlTagIdx = content.search(/<html/i)

  let startIdx = -1
  if (docTypeIdx !== -1) {
    startIdx = docTypeIdx
  } else if (htmlTagIdx !== -1) {
    startIdx = htmlTagIdx
  }

  if (startIdx !== -1) {
    content = content.substring(startIdx)
  }

  // 3. Locate the real end of the HTML document (</html>) and cut off trailing chat text
  const endHtmlIdx = content.toLowerCase().lastIndexOf('</html>')
  if (endHtmlIdx !== -1) {
    content = content.substring(0, endHtmlIdx + '</html>'.length)
  } else {
    // If </html> is missing (e.g. truncated stream), strip any markdown trailing fence
    content = content.replace(/\n?```\s*$/i, '')
  }

  return content.trim()
}

export function applyPatches(
  originalContent: string,
  patches: NotePatchItem[]
): { success: boolean; newContent: string; appliedCount: number; failedCount: number } {
  let content = originalContent
  let appliedCount = 0
  let failedCount = 0

  for (const patch of patches) {
    const search = patch.search
    const replace = patch.replace

    if (!search && !replace) continue

    // If search is empty, append to the end
    if (!search) {
      content = content ? `${content.trimEnd()}\n\n${replace}` : replace
      appliedCount++
      continue
    }

    // 1. Exact match
    if (content.includes(search)) {
      content = content.replace(search, replace)
      appliedCount++
      continue
    }

    // 2. Normalized line endings (\r\n vs \n)
    const normSearch = search.replace(/\r\n/g, '\n')
    const normContent = content.replace(/\r\n/g, '\n')
    if (normContent.includes(normSearch)) {
      const idx = normContent.indexOf(normSearch)
      content = normContent.substring(0, idx) + replace.replace(/\r\n/g, '\n') + normContent.substring(idx + normSearch.length)
      appliedCount++
      continue
    }

    // 3. Trimmed search match
    const trimmedSearch = search.trim()
    if (trimmedSearch && content.includes(trimmedSearch)) {
      content = content.replace(trimmedSearch, replace.trim())
      appliedCount++
      continue
    }

    // 4. Line-by-line whitespace-tolerant match
    const searchLines = search.split(/\r?\n/).map(l => l.trimEnd()).filter(Boolean)
    if (searchLines.length > 0) {
      const contentLines = content.split(/\r?\n/)
      let foundStart = -1
      for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
        let match = true
        for (let j = 0; j < searchLines.length; j++) {
          if (contentLines[i + j].trimEnd() !== searchLines[j]) {
            match = false
            break
          }
        }
        if (match) {
          foundStart = i
          break
        }
      }

      if (foundStart !== -1) {
        contentLines.splice(foundStart, searchLines.length, ...replace.split(/\r?\n/))
        content = contentLines.join('\n')
        appliedCount++
        continue
      }
    }

    failedCount++
  }

  return {
    success: appliedCount > 0,
    newContent: content,
    appliedCount,
    failedCount
  }
}

export function parseNoteEditActions(
  text: string,
  defaultTargetTitle: string,
  defaultTargetType: NoteType = 'note',
  defaultTargetNoteId?: string
): {
  displayText: string
  patchAction: NoteEditAction | null
  explicitTargetTitle?: string
} {
  if (!text) return { displayText: '', patchAction: null }

  let patchAction: NoteEditAction | null = null
  let explicitTargetTitle: string | undefined = undefined
  let cleanText = text

  // Helper to extract optional "Alvo: Nome da Nota" or "Target: Nome da Nota" from first line of block
  const extractLeadingTargetLine = (body: string): { target?: string; rest: string } => {
    const match = body.match(/^\s*(?:Alvo|Target|Nota|Arquivo)\s*:\s*([^\n]+)\n([\s\S]*)$/i)
    if (match && match[1]) {
      const cleaned = match[1].replace(/^["'`\[\]]+|["'`\[\]]+$/g, '').trim()
      if (cleaned) {
        return { target: cleaned, rest: match[2] }
      }
    }
    return { rest: body }
  }

  // 1. Check for <<<PATCH_NOTE>>> (with optional target="...") with SEARCH / REPLACE
  const patchRegex = /<<<(?:PATCH_NOTE|patch_note)(?:\s+target=["']([^"']+)["'])?>>>([\s\S]*?)(?:<<<(?:END_PATCH_NOTE|end_patch_note)>>>|$)/i
  const patchChunkRegex = /<<<<<<< SEARCH\s*\n?([\s\S]*?)\n?=======\s*\n?([\s\S]*?)\n?>>>>>>>/g

  const patchMatch = text.match(patchRegex)
  if (patchMatch && patchMatch[2]) {
    const attrTarget = patchMatch[1]?.trim()
    const { target: lineTarget, rest: rawChunks } = extractLeadingTargetLine(patchMatch[2])
    explicitTargetTitle = attrTarget || lineTarget || undefined

    const patches: NotePatchItem[] = []
    let chunk
    while ((chunk = patchChunkRegex.exec(rawChunks)) !== null) {
      if (chunk[1] !== undefined || chunk[2] !== undefined) {
        patches.push({
          search: chunk[1] || '',
          replace: chunk[2] || ''
        })
      }
    }

    if (patches.length > 0) {
      patchAction = {
        id: `edit_${Date.now()}`,
        type: 'patch',
        targetNoteId: explicitTargetTitle ? undefined : defaultTargetNoteId,
        targetTitle: explicitTargetTitle || defaultTargetTitle,
        targetType: defaultTargetType,
        patches,
        applied: false
      }
    }
  }

  // 2. Check for <<<REPLACE_NOTE>>> (with optional target="...")
  if (!patchAction) {
    const replaceRegex = /<<<(?:REPLACE_NOTE|replace_note)(?:\s+target=["']([^"']+)["'])?>>>([\s\S]*?)(?:<<<(?:END_REPLACE_NOTE|end_replace_note)>>>|$)/i
    const replaceMatch = text.match(replaceRegex)
    if (replaceMatch && replaceMatch[2] && replaceMatch[2].trim()) {
      const attrTarget = replaceMatch[1]?.trim()
      const { target: lineTarget, rest: cleanedBody } = extractLeadingTargetLine(replaceMatch[2])
      explicitTargetTitle = attrTarget || lineTarget || undefined

      if (cleanedBody.trim()) {
        patchAction = {
          id: `edit_${Date.now()}`,
          type: 'replace',
          targetNoteId: explicitTargetTitle ? undefined : defaultTargetNoteId,
          targetTitle: explicitTargetTitle || defaultTargetTitle,
          targetType: defaultTargetType,
          patches: [],
          replaceContent: cleanedBody.trim(),
          applied: false
        }
      }
    }
  }

  // Strip delimiters from displayed text
  cleanText = cleanText
    .replace(/<<<(?:PATCH_NOTE|patch_note)(?:\s+target=["'][^"']+["'])?>>>[\s\S]*?(?:<<<(?:END_PATCH_NOTE|end_patch_note)>>>|$)/gi, '')
    .replace(/<<<(?:REPLACE_NOTE|replace_note)(?:\s+target=["'][^"']+["'])?>>>[\s\S]*?(?:<<<(?:END_REPLACE_NOTE|end_replace_note)>>>|$)/gi, '')
    .replace(/<<<(?:TASK_QUEUE|task_queue)>>>[\s\S]*?(?:<<<(?:END_TASK_QUEUE|end_task_queue)>>>|$)/gi, '')
    .replace(/<<<(?:VAULT_TOOL|vault_tool)>>>[\s\S]*?(?:<<<(?:END_VAULT_TOOL|end_vault_tool)>>>|$)/gi, '')
    .trim()

  return { displayText: cleanText, patchAction, explicitTargetTitle }
}

export interface ParsedTaskAction {
  action: 'create' | 'update' | 'delete'
  title: string
  priority?: 'urgent' | 'high' | 'medium' | 'low' | 'none'
  deadline?: string
  tags?: string[]
  subtasks?: string[]
  description?: string
  boardId?: string
}

export function parseMessageTaskActions(text: string): { displayText: string; actions: ParsedTaskAction[] } {
  const actions: ParsedTaskAction[] = []
  if (!text || !text.includes('```task-action')) {
    return { displayText: text || '', actions }
  }

  const regex = /```task-action\s*([\s\S]*?)\s*```/g
  let match
  while ((match = regex.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1])
      if (parsed && parsed.title) {
        actions.push({
          action: parsed.action || 'create',
          title: parsed.title,
          priority: parsed.priority || 'medium',
          deadline: parsed.deadline,
          tags: Array.isArray(parsed.tags) ? parsed.tags : [],
          subtasks: Array.isArray(parsed.subtasks) ? parsed.subtasks : [],
          description: parsed.description || '',
          boardId: parsed.boardId || undefined
        })
      }
    } catch (e) {
      console.warn('Falha ao processar bloco task-action:', e)
    }
  }

  const displayText = text.replace(/```task-action\s*[\s\S]*?\s*```/g, '').trim()
  return { displayText, actions }
}

export const CANONICAL_AGENT_ICON_VARIANTS = [
  'split',
  'arch',
  'corner',
  'bubble',
  'stairs',
  'pill',
  'hill',
  'horizon',
  'wave',
  'badge',
  'peak',
  'crescent',
  'beam',
  'valley',
  'orbit'
] as const

export function pickAgentIconVariant(rawIcon?: string, fallbackSeed = ''): string {
  if (rawIcon) {
    const clean = rawIcon.trim().toLowerCase()
    if ((CANONICAL_AGENT_ICON_VARIANTS as readonly string[]).includes(clean)) {
      return clean
    }
  }
  let hash = 0
  const str = fallbackSeed || rawIcon || 'agent'
  for (let i = 0; i < str.length; i++) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0
  }
  return CANONICAL_AGENT_ICON_VARIANTS[hash % CANONICAL_AGENT_ICON_VARIANTS.length]
}

export interface ParsedAgentAction {
  action: 'create' | 'update' | 'delete'
  id?: string
  name: string
  icon?: string
  color?: string
  purpose?: 'text' | 'code' | 'image'
  specialistRole?: AgentSpecialistRole
  roleDescription?: string
  systemDirective?: string
  tone?: string
  rules?: string[]
  requiredQuestions?: string[]
  guardrails?: string[]
  targetFolder?: string
  outputTypes?: Array<'note' | 'tasks' | 'mindmap' | 'draw'>
  knowledgeNotes?: string[]
  knowledgeFolders?: string[]
  skills?: string[]
  memories?: string[]
}

export interface ParsedWorkflowAction {
  action: 'create' | 'update' | 'delete'
  id?: string
  name: string
  description?: string
  nodes?: Array<{
    id?: string
    kind?: string
    label?: string
    config?: Record<string, any>
  }>
  edges?: Array<{
    id?: string
    sourceNodeId?: string
    targetNodeId?: string
    branch?: string
    label?: string
  }>
}

export interface ParsedSquadAction {
  action: 'create' | 'update' | 'delete'
  id?: string
  name: string
  icon?: string
  color?: string
  description?: string
  objective?: string
  coordinatorAgentId?: string
  pipeline?: Array<{
    agentId?: string
    agentName?: string
    specialistRole?: AgentSpecialistRole
    icon?: string
    roleInSquad?: string
    customPrompt?: string
    expectedOutput?: 'note' | 'tasks' | 'html' | 'text'
  }>
}

export interface ParsedRunAction {
  targetType: 'agent' | 'squad' | 'workflow'
  targetId?: string
  targetName?: string
  prompt?: string
}

export function sanitizeAndParseJson(rawBlock: string): any {
  const trimmed = (rawBlock || '').trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    // Remover comentários // fora de strings e vírgulas sobrando antes de } ou ]
    let cleaned = ''
    let inString = false
    let escape = false
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]
      if (escape) {
        cleaned += ch
        escape = false
        continue
      }
      if (ch === '\\' && inString) {
        cleaned += ch
        escape = true
        continue
      }
      if (ch === '"') {
        inString = !inString
        cleaned += ch
        continue
      }
      if (!inString && ch === '/' && trimmed[i + 1] === '/') {
        while (i < trimmed.length && trimmed[i] !== '\n') i++
        cleaned += '\n'
        continue
      }
      cleaned += ch
    }
    cleaned = cleaned.replace(/,\s*([}\]])/g, '$1')
    try {
      return JSON.parse(cleaned)
    } catch {
      const objStart = cleaned.indexOf('{')
      const arrStart = cleaned.indexOf('[')
      const start =
        objStart !== -1 && (arrStart === -1 || objStart < arrStart) ? objStart : arrStart
      const end =
        start === objStart ? cleaned.lastIndexOf('}') : cleaned.lastIndexOf(']')
      if (start !== -1 && end > start) {
        return JSON.parse(cleaned.slice(start, end + 1))
      }
      throw new Error('JSON inválido no bloco de ação')
    }
  }
}

export function parseMasterActions(text: string): {
  displayText: string
  taskActions: ParsedTaskAction[]
  agentActions: ParsedAgentAction[]
  workflowActions: ParsedWorkflowAction[]
  squadActions: ParsedSquadAction[]
  runActions: ParsedRunAction[]
} {
  const taskActions: ParsedTaskAction[] = []
  const agentActions: ParsedAgentAction[] = []
  const workflowActions: ParsedWorkflowAction[] = []
  const squadActions: ParsedSquadAction[] = []
  const runActions: ParsedRunAction[] = []

  if (!text) {
    return { displayText: '', taskActions, agentActions, workflowActions, squadActions, runActions }
  }

  const pushAgentItem = (item: any) => {
    if (!item || !item.name) return
    agentActions.push({
      action: item.action || 'create',
      id: item.id,
      name: item.name,
      icon: pickAgentIconVariant(item.icon, item.name),
      color: item.color || '#6366f1',
      purpose: item.purpose === 'code' || item.purpose === 'image' ? item.purpose : 'text',
      specialistRole: item.specialistRole || 'custom',
      roleDescription: item.roleDescription || '',
      systemDirective: item.systemDirective || '',
      tone: item.tone || '',
      rules: Array.isArray(item.rules) ? item.rules : [],
      requiredQuestions: Array.isArray(item.requiredQuestions) ? item.requiredQuestions : [],
      guardrails: Array.isArray(item.guardrails) ? item.guardrails : [],
      targetFolder: item.targetFolder,
      outputTypes: Array.isArray(item.outputTypes) ? item.outputTypes : undefined,
      knowledgeNotes: Array.isArray(item.knowledgeNotes) ? item.knowledgeNotes : [],
      knowledgeFolders: Array.isArray(item.knowledgeFolders) ? item.knowledgeFolders : [],
      skills: Array.isArray(item.skills) ? item.skills : [],
      memories: Array.isArray(item.memories) ? item.memories : []
    })
  }

  const pushWorkflowItem = (item: any) => {
    if (!item || !item.name) return
    workflowActions.push({
      action: item.action || 'create',
      id: item.id,
      name: item.name,
      description: item.description || '',
      nodes: Array.isArray(item.nodes) ? item.nodes : [],
      edges: Array.isArray(item.edges) ? item.edges : []
    })
  }

  const pushSquadItem = (item: any) => {
    if (!item || !item.name) return
    squadActions.push({
      action: item.action || 'create',
      id: item.id,
      name: item.name,
      icon: item.icon || 'Users',
      color: item.color || '#6366f1',
      description: item.description || '',
      objective: item.objective || item.description || '',
      coordinatorAgentId: item.coordinatorAgentId,
      pipeline: Array.isArray(item.pipeline) ? item.pipeline : []
    })
  }

  const pushTaskItem = (item: any) => {
    if (!item || !item.title) return
    taskActions.push({
      action: item.action || 'create',
      title: item.title,
      priority: item.priority || 'medium',
      deadline: item.deadline,
      tags: Array.isArray(item.tags) ? item.tags : [],
      subtasks: Array.isArray(item.subtasks) ? item.subtasks : [],
      description: item.description || '',
      boardId: item.boardId || undefined
    })
  }

  const pushRunItem = (item: any) => {
    if (!item || (!item.targetType && !item.targetId && !item.targetName)) return
    runActions.push({
      targetType: item.targetType || 'agent',
      targetId: item.targetId,
      targetName: item.targetName,
      prompt: item.prompt
    })
  }

  // Parse task-action / task_action
  if (/```task[-_]action/i.test(text)) {
    const regex = /```task[-_]action\s*([\s\S]*?)(?:\s*```|$)/gi
    let match
    while ((match = regex.exec(text)) !== null) {
      try {
        const parsed = sanitizeAndParseJson(match[1])
        const items = Array.isArray(parsed) ? parsed : [parsed]
        items.forEach(pushTaskItem)
      } catch (e) {
        console.warn('Falha ao processar bloco task-action:', e)
      }
    }
  }

  // Parse agent-action / agent_action
  if (/```agent[-_]action/i.test(text)) {
    const regex = /```agent[-_]action\s*([\s\S]*?)(?:\s*```|$)/gi
    let match
    while ((match = regex.exec(text)) !== null) {
      try {
        const parsed = sanitizeAndParseJson(match[1])
        const items = Array.isArray(parsed) ? parsed : [parsed]
        items.forEach(pushAgentItem)
      } catch (e) {
        console.warn('Falha ao processar bloco agent-action:', e)
      }
    }
  }

  // Parse workflow-action / workflow_action
  if (/```workflow[-_]action/i.test(text)) {
    const regex = /```workflow[-_]action\s*([\s\S]*?)(?:\s*```|$)/gi
    let match
    while ((match = regex.exec(text)) !== null) {
      try {
        const parsed = sanitizeAndParseJson(match[1])
        const items = Array.isArray(parsed) ? parsed : [parsed]
        items.forEach(pushWorkflowItem)
      } catch (e) {
        console.warn('Falha ao processar bloco workflow-action:', e)
      }
    }
  }

  // Parse squad-action / squad_action
  if (/```squad[-_]action/i.test(text)) {
    const regex = /```squad[-_]action\s*([\s\S]*?)(?:\s*```|$)/gi
    let match
    while ((match = regex.exec(text)) !== null) {
      try {
        const parsed = sanitizeAndParseJson(match[1])
        const items = Array.isArray(parsed) ? parsed : [parsed]
        items.forEach(pushSquadItem)
      } catch (e) {
        console.warn('Falha ao processar bloco squad-action:', e)
      }
    }
  }

  // Parse run-action / run_action (execução imediata de agente, departamento ou workflow direto do chat)
  if (/```run[-_]action/i.test(text)) {
    const regex = /```run[-_]action\s*([\s\S]*?)(?:\s*```|$)/gi
    let match
    while ((match = regex.exec(text)) !== null) {
      try {
        const parsed = sanitizeAndParseJson(match[1])
        const items = Array.isArray(parsed) ? parsed : [parsed]
        items.forEach(pushRunItem)
      } catch (e) {
        console.warn('Falha ao processar bloco run-action:', e)
      }
    }
  }

  // Fallback para blocos ```json genéricos caso o LLM tenha emitido a estrutura no formato JSON padrão
  const consumedGenericJsonBlocks: string[] = []
  if (/```json\s*[\s\S]*?```/i.test(text)) {
    const jsonRegex = /```json\s*([\s\S]*?)\s*```/gi
    let match
    while ((match = jsonRegex.exec(text)) !== null) {
      try {
        const parsed = sanitizeAndParseJson(match[1])
        const items = Array.isArray(parsed) ? parsed : [parsed]
        let matchedAction = false
        for (const item of items) {
          if (!item || typeof item !== 'object') continue
          if (Array.isArray(item.nodes) && item.name) {
            if (!workflowActions.some(w => w.name === item.name)) pushWorkflowItem(item)
            matchedAction = true
          } else if (Array.isArray(item.pipeline) && item.name) {
            if (!squadActions.some(s => s.name === item.name)) pushSquadItem(item)
            matchedAction = true
          } else if ((item.specialistRole || item.systemDirective || item.roleDescription) && item.name) {
            if (!agentActions.some(a => a.name === item.name)) pushAgentItem(item)
            matchedAction = true
          } else if (item.targetType && (item.targetName || item.targetId)) {
            pushRunItem(item)
            matchedAction = true
          }
        }
        if (matchedAction) {
          consumedGenericJsonBlocks.push(match[0])
        }
      } catch {
        // Ignorar JSON genérico ilustrativo que não seja ação do Pyrite
      }
    }
  }

  let displayText = text
    .replace(/```task[-_]action\s*[\s\S]*?(?:\s*```|$)/gi, '')
    .replace(/```agent[-_]action\s*[\s\S]*?(?:\s*```|$)/gi, '')
    .replace(/```workflow[-_]action\s*[\s\S]*?(?:\s*```|$)/gi, '')
    .replace(/```squad[-_]action\s*[\s\S]*?(?:\s*```|$)/gi, '')
    .replace(/```run[-_]action\s*[\s\S]*?(?:\s*```|$)/gi, '')
    .replace(/\[MEM[ÓO]RIA:\s*[^\]]+?\]/gi, '')
    .replace(/\[CONSULTAR:\s*[^|\]]+?\s*\|\s*[^\]]+?\]/gi, '')
    .replace(/<<<(?:PATCH_NOTE|patch_note)(?:\s+target=["'][^"']+["'])?>>>[\s\S]*?(?:<<<(?:END_PATCH_NOTE|end_patch_note)>>>|$)/gi, '')
    .replace(/<<<(?:REPLACE_NOTE|replace_note)(?:\s+target=["'][^"']+["'])?>>>[\s\S]*?(?:<<<(?:END_REPLACE_NOTE|end_replace_note)>>>|$)/gi, '')
    .replace(/<<<(?:TASK_QUEUE|task_queue)>>>[\s\S]*?(?:<<<(?:END_TASK_QUEUE|end_task_queue)>>>|$)/gi, '')
    .replace(/<<<(?:VAULT_TOOL|vault_tool)>>>[\s\S]*?(?:<<<(?:END_VAULT_TOOL|end_vault_tool)>>>|$)/gi, '')

  for (const rawBlock of consumedGenericJsonBlocks) {
    displayText = displayText.replace(rawBlock, '')
  }

  return {
    displayText: displayText.trim(),
    taskActions,
    agentActions,
    workflowActions,
    squadActions,
    runActions
  }
}

export function parseThoughtBlocks(text: string): { thoughts: string[]; cleanText: string } {
  const thoughts: string[] = []
  if (!text) return { thoughts, cleanText: '' }

  const thoughtRegex = /<(?:thought|think)>([\s\S]*?)<\/(?:thought|think)>/gi
  let match
  while ((match = thoughtRegex.exec(text)) !== null) {
    if (match[1] && match[1].trim()) {
      thoughts.push(match[1].trim())
    }
  }

  const cleanText = text.replace(/<(?:thought|think)>[\s\S]*?<\/(?:thought|think)>/gi, '').trim()
  return { thoughts, cleanText }
}

export const CollapsibleThought: React.FC<{ thought: string }> = ({ thought }) => {
  const [isOpen, setIsOpen] = useState(false)
  return (
    <div className="my-1">
      <button
        type="button"
        onClick={() => setIsOpen(o => !o)}
        className="flex items-center gap-1.5 text-zinc-400 hover:text-zinc-200 transition-colors cursor-pointer text-xs py-0.5 select-none group"
      >
        <span className="group-hover:text-zinc-200">Processo de raciocínio</span>
        <ChevronRight className={`w-3 h-3 text-zinc-500 group-hover:text-zinc-400 transition-transform duration-200 ${isOpen ? 'rotate-90' : ''}`} />
      </button>
      {isOpen && (
        <div className="mt-1 ml-1 pl-3 border-l border-zinc-800 text-[11px] text-zinc-400 font-mono whitespace-pre-wrap leading-relaxed max-h-48 overflow-y-auto custom-chat-scrollbar">
          {thought}
        </div>
      )}
    </div>
  )
}

export const ExecutionQueueCard: React.FC<{ steps: ExecutionQueueStep[] }> = ({ steps }) => {
  const [isOpen, setIsOpen] = useState(true)
  if (!steps || steps.length === 0) return null

  const doneCount = steps.filter(s => s.status === 'done').length
  const isRunning = steps.some(s => s.status === 'running')

  return (
    <div className="my-1.5 rounded-xl border border-zinc-800/80 bg-[#101117] overflow-hidden text-xs">
      <button
        type="button"
        onClick={() => setIsOpen(o => !o)}
        className="w-full flex items-center justify-between px-3 py-2 bg-zinc-900/60 hover:bg-zinc-900/90 transition-colors cursor-pointer select-none"
      >
        <div className="flex items-center gap-2 min-w-0">
          {isRunning ? (
            <Loader2 className="w-3.5 h-3.5 text-[var(--accent)] animate-spin shrink-0" />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          )}
          <span className="font-medium text-zinc-200 truncate">
            {isRunning ? 'Executando fila de tarefas...' : 'Fila de Execução Concluída'}
          </span>
          <span className="text-[10px] font-mono text-zinc-500 shrink-0">
            ({doneCount}/{steps.length})
          </span>
        </div>
        <ChevronRight className={`w-3.5 h-3.5 text-zinc-500 transition-transform duration-200 ${isOpen ? 'rotate-90' : ''}`} />
      </button>

      {isOpen && (
        <div className="px-3 py-2 space-y-1 border-t border-zinc-800/60">
          {steps.map((step, idx) => (
            <div key={step.id || idx} className="flex items-center justify-between gap-2 text-[11px] py-0.5">
              <div className="flex items-center gap-2 min-w-0">
                {step.status === 'done' ? (
                  <Check className="w-3 h-3 text-emerald-400 shrink-0 stroke-[2.5]" />
                ) : step.status === 'running' ? (
                  <Loader2 className="w-3 h-3 text-[var(--accent)] animate-spin shrink-0" />
                ) : step.status === 'error' ? (
                  <X className="w-3 h-3 text-rose-400 shrink-0" />
                ) : (
                  <Clock className="w-3 h-3 text-zinc-600 shrink-0" />
                )}
                <span
                  className={`truncate ${
                    step.status === 'done'
                      ? 'text-zinc-300'
                      : step.status === 'running'
                      ? 'text-zinc-100 font-medium'
                      : step.status === 'error'
                      ? 'text-rose-300'
                      : 'text-zinc-500'
                  }`}
                >
                  {step.label}
                </span>
              </div>
              {step.detail && (
                <span className="text-[10px] font-mono text-zinc-500 bg-zinc-900/90 border border-zinc-800 px-1.5 py-0.5 rounded shrink-0 max-w-[140px] truncate">
                  {step.detail}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const DiffProposalCard: React.FC<{
  edit: NoteEditAction
  allNotes?: Note[]
  referenceNoteIds?: string[]
  onApply: () => void
  onDiscard: () => void
  onUndo?: () => void
  onChangeTarget?: (note: Note) => void
}> = ({ edit, allNotes = [], referenceNoteIds = [], onApply, onDiscard, onUndo, onChangeTarget }) => {
  const [isExpanded, setIsExpanded] = useState(true)
  const [isPickingTarget, setIsPickingTarget] = useState(false)

  const isTargetReference = Boolean(edit.targetNoteId && referenceNoteIds.includes(edit.targetNoteId))

  return (
    <div className="mt-2 rounded-xl border border-zinc-800/90 bg-[#121319] overflow-hidden text-xs shadow-md">
      {/* Header Bar */}
      <div className="flex items-center justify-between px-3.5 py-2.5 bg-zinc-900/70 border-b border-zinc-800/80 gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-5 h-5 rounded-md bg-[var(--accent)]/15 text-[var(--accent)] flex items-center justify-center shrink-0">
            <Pencil className="w-3 h-3" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="font-semibold text-zinc-200 text-xs truncate">
                Edição em "{edit.targetTitle}"
              </span>
              {!edit.applied && !edit.discarded && onChangeTarget && allNotes.length > 1 && (
                <button
                  type="button"
                  onClick={() => setIsPickingTarget(v => !v)}
                  className="text-[10px] text-zinc-400 hover:text-[var(--accent)] underline decoration-dotted cursor-pointer shrink-0"
                  title="Trocar a nota onde esta alteração será aplicada"
                >
                  trocar alvo
                </button>
              )}
            </div>
            <div className="text-[10px] text-zinc-500 font-mono">
              {edit.type === 'patch'
                ? `Edição Cirúrgica (${edit.patches.length} ${edit.patches.length === 1 ? 'trecho' : 'trechos'})`
                : 'Substituição de Conteúdo'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {edit.applied ? (
            <>
              <span className="flex items-center gap-1 text-[10px] font-medium text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full">
                <Check className="w-3 h-3 stroke-[2.5]" />
                <span>Aplicado</span>
              </span>
              {edit.snapshotId && onUndo && (
                <button
                  type="button"
                  onClick={onUndo}
                  className="flex items-center gap-1 text-[10px] font-medium text-amber-300 hover:text-amber-200 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/25 px-2 py-0.5 rounded-full transition-colors cursor-pointer"
                  title="Desfazer esta alteração e restaurar o conteúdo anterior da nota"
                >
                  <RotateCcw className="w-2.5 h-2.5" />
                  <span>Desfazer</span>
                </button>
              )}
            </>
          ) : edit.undone ? (
            <span className="flex items-center gap-1 text-[10px] font-medium text-sky-300 bg-sky-500/10 border border-sky-500/20 px-2 py-0.5 rounded-full">
              <RotateCcw className="w-2.5 h-2.5" />
              <span>Desfeito</span>
            </span>
          ) : edit.discarded ? (
            <span className="text-[10px] font-medium text-zinc-500 bg-zinc-800/60 px-2 py-0.5 rounded-full">
              Descartado
            </span>
          ) : (
            <span className="text-[10px] font-medium text-amber-400 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded-full">
              Pendente
            </span>
          )}

          <button
            type="button"
            onClick={() => setIsExpanded(o => !o)}
            className="text-zinc-500 hover:text-zinc-300 p-0.5 cursor-pointer transition-colors"
            title={isExpanded ? 'Recolher pré-visualização' : 'Expandir pré-visualização'}
          >
            <ChevronRight className={`w-3.5 h-3.5 transition-transform duration-200 ${isExpanded ? 'rotate-90' : ''}`} />
          </button>
        </div>
      </div>

      {/* Optional Target Note Selector */}
      {isPickingTarget && !edit.applied && !edit.discarded && onChangeTarget && (
        <div className="px-3.5 py-2 bg-zinc-950/90 border-b border-zinc-800/80 space-y-1.5">
          <div className="text-[10px] font-medium text-zinc-400">
            Selecione a nota de destino para aplicar esta edição:
          </div>
          <div className="max-h-36 overflow-y-auto space-y-0.5 custom-chat-scrollbar">
            {allNotes
              .filter(n => n.type !== 'draw')
              .slice(0, 40)
              .map(n => {
                const isSelected = edit.targetNoteId ? n.id === edit.targetNoteId : n.title === edit.targetTitle
                return (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => {
                      onChangeTarget(n)
                      setIsPickingTarget(false)
                    }}
                    className={`w-full text-left px-2 py-1 rounded-md text-[11px] flex items-center justify-between transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-[var(--accent)]/15 text-[var(--accent)] font-medium'
                        : 'text-zinc-300 hover:bg-zinc-800/80'
                    }`}
                  >
                    <span className="truncate">{n.title}</span>
                    <span className="text-[9px] text-zinc-500 ml-2 shrink-0">{n.folder || 'Início'}</span>
                  </button>
                )
              })}
          </div>
        </div>
      )}

      {/* Safety warning if target appears to be a reference note */}
      {isTargetReference && !edit.applied && !edit.discarded && (
        <div className="px-3.5 py-1.5 bg-amber-500/10 border-b border-amber-500/20 flex items-center gap-1.5 text-[10px] text-amber-300">
          <AlertTriangle className="w-3 h-3 shrink-0" />
          <span>Atenção: esta nota está vinculada como referência (@). Confirme o destino antes de aplicar.</span>
        </div>
      )}

      {/* Diff Preview Body */}
      {isExpanded && (
        <div className="p-3 bg-[#0d0e12] space-y-2.5 max-h-72 overflow-y-auto custom-chat-scrollbar">
          {edit.type === 'patch' ? (
            edit.patches.map((patch, idx) => (
              <div key={idx} className="space-y-1.5 border border-zinc-800/80 rounded-lg p-2 bg-zinc-950/40">
                {edit.patches.length > 1 && (
                  <div className="text-[9px] font-mono text-zinc-500">
                    TRECHO #{idx + 1}
                  </div>
                )}
                {/* Search / Before (Red) */}
                {patch.search && (
                  <div className="p-2 rounded bg-rose-950/20 border border-rose-900/30 text-rose-300 font-mono text-[11px] whitespace-pre-wrap leading-relaxed select-text">
                    <div className="text-[9px] font-bold text-rose-400 uppercase tracking-wider mb-0.5 select-none">
                      - Original (Será substituído):
                    </div>
                    {patch.search}
                  </div>
                )}
                {/* Replace / After (Green) */}
                <div className="p-2 rounded bg-emerald-950/20 border border-emerald-900/30 text-emerald-300 font-mono text-[11px] whitespace-pre-wrap leading-relaxed select-text">
                  <div className="text-[9px] font-bold text-emerald-400 uppercase tracking-wider mb-0.5 select-none">
                    + Novo Conteúdo:
                  </div>
                  {patch.replace}
                </div>
              </div>
            ))
          ) : (
            <div className="p-2.5 rounded-lg bg-emerald-950/20 border border-emerald-900/30 text-emerald-300 font-mono text-[11px] whitespace-pre-wrap leading-relaxed max-h-60 overflow-y-auto custom-chat-scrollbar select-text">
              <div className="text-[9px] font-bold text-emerald-400 uppercase tracking-wider mb-1 select-none">
                + Novo Conteúdo Completo:
              </div>
              {edit.replaceContent}
            </div>
          )}
        </div>
      )}

      {/* Footer Actions (Only when not applied and not discarded) */}
      {!edit.applied && !edit.discarded && (
        <div className="px-3.5 py-2 bg-zinc-900/50 border-t border-zinc-800/60 flex items-center justify-between gap-2">
          <span className="text-[10px] text-zinc-500">
            Deseja gravar esta alteração no arquivo agora?
          </span>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onDiscard}
              className="px-2.5 py-1 rounded-lg text-[11px] font-medium text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 transition-colors cursor-pointer"
            >
              Descartar
            </button>

            <button
              type="button"
              onClick={onApply}
              className="px-3 py-1 rounded-lg text-[11px] font-semibold bg-emerald-500 hover:bg-emerald-600 text-zinc-950 transition-colors shadow-sm flex items-center gap-1.5 cursor-pointer"
            >
              <Check className="w-3.5 h-3.5 stroke-[2.5]" />
              <span>Aplicar na Nota</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

interface TaskActionsCollapsibleProps {
  messageId: string
  actions: ParsedTaskAction[]
  executedTaskActions: Record<string, boolean>
  tasks?: TaskItem[]
  onExecute: (act: ParsedTaskAction, key: string) => void
  onOpenTasks?: () => void
  taskBoards?: TaskBoard[]
  defaultBoardId?: string
}

export const TaskActionsCollapsible: React.FC<TaskActionsCollapsibleProps> = ({
  messageId,
  actions,
  executedTaskActions,
  tasks = [],
  onExecute,
  onOpenTasks,
  taskBoards = [],
  defaultBoardId
}) => {
  const [isOpen, setIsOpen] = useState(false)

  const targetBoardId = actions[0]?.boardId || defaultBoardId || 'default'
  const board = taskBoards.find(b => b.id === targetBoardId)
  const boardName = board?.name || 'Geral'

  const total = actions.length
  const isTaskExecuted = (act: ParsedTaskAction, idx: number) => {
    const key = `${messageId}_${idx}`
    if (executedTaskActions[key]) return true
    if (tasks && tasks.some(t => t.title.trim().toLowerCase() === act.title.trim().toLowerCase())) {
      return true
    }
    return false
  }

  const completedCount = actions.filter((act, idx) => isTaskExecuted(act, idx)).length
  const allDone = completedCount >= total

  return (
    <div className="my-1.5 text-xs">
      <div className="flex items-center gap-2 py-0.5 group">
        <button
          type="button"
          onClick={() => setIsOpen(o => !o)}
          className="flex items-center gap-1.5 text-zinc-400 hover:text-zinc-200 transition-colors cursor-pointer text-xs select-none min-w-0"
        >
          <span className="truncate">
            {allDone
              ? `Criou ${total} ${total === 1 ? 'tarefa' : 'tarefas'} no projeto "${boardName}"`
              : `Processou ${completedCount}/${total} tarefas em "${boardName}"`}
          </span>
          <ChevronRight className={`w-3 h-3 text-zinc-500 group-hover:text-zinc-400 transition-transform duration-200 ${isOpen ? 'rotate-90' : ''}`} />
        </button>

        {onOpenTasks && (
          <button
            type="button"
            onClick={onOpenTasks}
            className="text-[11px] text-zinc-500 hover:text-[var(--accent)] flex items-center gap-0.5 ml-auto shrink-0 transition-colors cursor-pointer"
            title="Abrir quadro de tarefas"
          >
            <span>Ver no quadro</span>
            <span>→</span>
          </button>
        )}
      </div>

      {isOpen && (
        <div className="mt-1 ml-1 pl-3 border-l border-zinc-800 space-y-1 py-1 max-h-56 overflow-y-auto custom-chat-scrollbar">
          {actions.map((act, idx) => {
            const isDone = isTaskExecuted(act, idx)

            return (
              <div
                key={idx}
                className="flex items-center justify-between gap-2 text-[11px] py-0.5 text-zinc-300 hover:text-zinc-100"
              >
                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                  <span className="text-emerald-400 shrink-0 text-xs">✓</span>
                  <span className="truncate font-medium">{act.title}</span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {act.priority && act.priority !== 'none' && (
                    <span className={`text-[9px] font-mono px-1 py-0.2 rounded ${
                      act.priority === 'urgent'
                        ? 'bg-rose-500/20 text-rose-300'
                        : act.priority === 'high'
                        ? 'bg-amber-500/20 text-amber-300'
                        : 'bg-zinc-800 text-zinc-400'
                    }`}>
                      {act.priority}
                    </span>
                  )}
                  {act.subtasks && act.subtasks.length > 0 && (
                    <span className="text-[10px] text-zinc-500 font-mono hidden sm:inline">
                      {act.subtasks.length} subtarefas
                    </span>
                  )}
                  {!isDone && (
                    <button
                      type="button"
                      onClick={() => onExecute(act, `${messageId}_${idx}`)}
                      className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 cursor-pointer transition-colors"
                    >
                      + Criar
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export const AgentActionsCollapsible: React.FC<{
  actions: ParsedAgentAction[]
  onOpenAgent: (agentId?: string) => void
  onUseAgentHere?: (agentIdOrName: string) => void
}> = ({ actions, onOpenAgent, onUseAgentHere }) => {
  const [isOpen, setIsOpen] = useState(true)
  const total = actions.length
  if (total === 0) return null
  const first = actions[0]
  const verb = first.action === 'delete' ? 'Removeu' : first.action === 'update' ? 'Atualizou' : 'Criou'

  return (
    <div className="my-1.5 rounded-xl border border-indigo-500/25 bg-[#12131c] p-2.5 text-xs space-y-2 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setIsOpen(o => !o)}
          className="flex items-center gap-1.5 text-zinc-200 hover:text-white transition-colors cursor-pointer text-xs font-medium select-none min-w-0"
        >
          <AgentIcon variant={first.icon || 'split'} size={18} className="shrink-0 rounded-md" />
          <span className="truncate">
            {total === 1 ? `${verb} agente "${first.name}"` : `${verb} ${total} agentes especialistas`}
          </span>
          <ChevronRight className={`w-3.5 h-3.5 text-zinc-500 transition-transform duration-200 ${isOpen ? 'rotate-90' : ''}`} />
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          {onUseAgentHere && first.action !== 'delete' && (
            <button
              type="button"
              onClick={() => onUseAgentHere(first.id || first.name)}
              className="text-[10px] px-2 py-0.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-300 font-medium transition-colors cursor-pointer"
              title="Selecionar este agente para conversar direto aqui no Assistente Global"
            >
              Usar aqui
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenAgent(first.id || first.name)}
            className="text-[10px] text-zinc-400 hover:text-indigo-300 flex items-center gap-0.5 shrink-0 transition-colors cursor-pointer"
          >
            <span>Abrir</span>
            <span>→</span>
          </button>
        </div>
      </div>

      {isOpen && (
        <div className="pl-2 border-l border-indigo-500/25 space-y-2 py-0.5 max-h-60 overflow-y-auto custom-chat-scrollbar">
          {actions.map((act, idx) => (
            <div key={idx} className="text-[11px] space-y-1 bg-zinc-900/50 rounded-lg p-2 border border-zinc-800/70">
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <AgentIcon variant={act.icon || 'split'} size={16} className="shrink-0 rounded-xs" />
                  <span className="font-semibold text-zinc-100 truncate">{act.name}</span>
                  {act.purpose && (
                    <span className="px-1.5 py-0.2 rounded text-[9px] font-mono uppercase bg-indigo-500/15 text-indigo-300 border border-indigo-500/25">
                      {act.purpose === 'code' ? 'Código' : act.purpose === 'image' ? 'Imagem' : 'Texto'}
                    </span>
                  )}
                </div>
                {onUseAgentHere && act.action !== 'delete' && total > 1 && (
                  <button
                    type="button"
                    onClick={() => onUseAgentHere(act.id || act.name)}
                    className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-indigo-300 cursor-pointer shrink-0"
                  >
                    Ativar aqui
                  </button>
                )}
              </div>
              {act.roleDescription && (
                <p className="text-zinc-400 text-[10px] leading-relaxed">{act.roleDescription}</p>
              )}
              {((act.rules && act.rules.length > 0) || (act.knowledgeNotes && act.knowledgeNotes.length > 0)) && (
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {act.rules && act.rules.length > 0 && (
                    <span className="text-[9px] px-1.5 py-0.2 rounded bg-zinc-800/80 text-zinc-400">
                      {act.rules.length} diretrizes
                    </span>
                  )}
                  {act.targetFolder && (
                    <span className="text-[9px] px-1.5 py-0.2 rounded bg-zinc-800/80 text-zinc-400">
                      Pasta: {act.targetFolder}
                    </span>
                  )}
                  {act.knowledgeNotes && act.knowledgeNotes.length > 0 && (
                    <span className="text-[9px] px-1.5 py-0.2 rounded bg-emerald-500/10 text-emerald-300">
                      {act.knowledgeNotes.length} notas vinculadas
                    </span>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const WorkflowActionsCollapsible: React.FC<{
  actions: ParsedWorkflowAction[]
  onOpenWorkflow: (workflowId?: string) => void
  onRunWorkflowHere?: (workflowIdOrName: string) => void
}> = ({ actions, onOpenWorkflow, onRunWorkflowHere }) => {
  const [isOpen, setIsOpen] = useState(true)
  const total = actions.length
  if (total === 0) return null
  const first = actions[0]
  const stagesCount = first.nodes?.length || 0

  return (
    <div className="my-1.5 rounded-xl border border-emerald-500/25 bg-[#101815] p-2.5 text-xs space-y-2 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setIsOpen(o => !o)}
          className="flex items-center gap-1.5 text-zinc-200 hover:text-white transition-colors cursor-pointer text-xs font-medium select-none min-w-0"
        >
          <Zap className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          <span className="truncate">
            {total === 1
              ? `Fluxo "${first.name}" (${stagesCount} etapas)`
              : `${total} fluxos no Flow Canvas`}
          </span>
          <ChevronRight className={`w-3.5 h-3.5 text-zinc-500 transition-transform duration-200 ${isOpen ? 'rotate-90' : ''}`} />
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          {onRunWorkflowHere && first.action !== 'delete' && (
            <button
              type="button"
              onClick={() => onRunWorkflowHere(first.id || first.name)}
              className="text-[10px] px-2 py-0.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-emerald-300 font-semibold flex items-center gap-1 transition-colors cursor-pointer"
              title="Executar este fluxo de trabalho agora mesmo aqui no Assistente"
            >
              <Play className="w-2.5 h-2.5 fill-current" />
              <span>Executar aqui</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenWorkflow(first.id || first.name)}
            className="text-[10px] text-zinc-400 hover:text-emerald-300 flex items-center gap-0.5 shrink-0 transition-colors cursor-pointer"
          >
            <span>Flow</span>
            <span>→</span>
          </button>
        </div>
      </div>

      {isOpen && (
        <div className="pl-2 border-l border-emerald-500/25 space-y-2 py-0.5 max-h-56 overflow-y-auto custom-chat-scrollbar">
          {actions.map((wf, idx) => (
            <div key={idx} className="text-[11px] space-y-1 bg-zinc-900/50 rounded-lg p-2 border border-zinc-800/70">
              <div className="font-semibold text-zinc-100">{wf.name}</div>
              {wf.description && <p className="text-zinc-400 text-[10px]">{wf.description}</p>}
              {wf.nodes && wf.nodes.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  {wf.nodes.map((node, ni) => (
                    <React.Fragment key={ni}>
                      <span className="px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-700/60 text-[10px] text-zinc-200">
                        {node.label || node.kind || `Nó ${ni + 1}`}
                      </span>
                      {ni < (wf.nodes?.length || 0) - 1 && <span className="text-emerald-500/70 text-[10px]">→</span>}
                    </React.Fragment>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const SquadActionsCollapsible: React.FC<{
  actions: ParsedSquadAction[]
  onOpenSquad: (squadId?: string) => void
  onUseSquadHere?: (squadIdOrName: string) => void
}> = ({ actions, onOpenSquad, onUseSquadHere }) => {
  const [isOpen, setIsOpen] = useState(true)
  const total = actions.length
  if (total === 0) return null
  const first = actions[0]
  const membersCount = first.pipeline?.length || 0

  return (
    <div className="my-1.5 rounded-xl border border-amber-500/25 bg-[#181510] p-2.5 text-xs space-y-2 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setIsOpen(o => !o)}
          className="flex items-center gap-1.5 text-zinc-200 hover:text-white transition-colors cursor-pointer text-xs font-medium select-none min-w-0"
        >
          <Users className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span className="truncate">
            {total === 1
              ? `Departamento "${first.name}" (${membersCount} especialistas)`
              : `${total} departamentos na equipe`}
          </span>
          <ChevronRight className={`w-3.5 h-3.5 text-zinc-500 transition-transform duration-200 ${isOpen ? 'rotate-90' : ''}`} />
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          {onUseSquadHere && first.action !== 'delete' && (
            <button
              type="button"
              onClick={() => onUseSquadHere(first.id || first.name)}
              className="text-[10px] px-2 py-0.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 font-semibold transition-colors cursor-pointer"
              title="Ativar este Departamento para conversar direto aqui no Assistente Global"
            >
              Ativar aqui
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenSquad(first.id || first.name)}
            className="text-[10px] text-zinc-400 hover:text-amber-300 flex items-center gap-0.5 shrink-0 transition-colors cursor-pointer"
          >
            <span>Abrir</span>
            <span>→</span>
          </button>
        </div>
      </div>

      {isOpen && (
        <div className="pl-2 border-l border-amber-500/25 space-y-1.5 py-0.5 max-h-56 overflow-y-auto custom-chat-scrollbar">
          {actions.map((sq, idx) => (
            <div key={idx} className="text-[11px] space-y-1 bg-zinc-900/50 rounded-lg p-2 border border-zinc-800/70">
              <div className="font-semibold text-zinc-100">{sq.name}</div>
              {(sq.objective || sq.description) && (
                <p className="text-zinc-400 text-[10px]">{sq.objective || sq.description}</p>
              )}
              {sq.pipeline && sq.pipeline.length > 0 && (
                <div className="space-y-1 pt-0.5">
                  {sq.pipeline.map((step, si) => (
                    <div key={si} className="text-[10px] text-zinc-300 flex items-center justify-between gap-2 bg-zinc-950/60 px-2 py-1 rounded">
                      <div className="flex items-center gap-1.5 truncate">
                        <span className="text-amber-400 font-mono font-bold">#{si + 1}</span>
                        <span className="truncate font-medium">{step.agentName || step.roleInSquad || step.agentId}</span>
                      </div>
                      {step.expectedOutput && (
                        <span className="text-[9px] font-mono uppercase px-1.5 py-0.2 rounded bg-zinc-800 text-zinc-400 shrink-0">
                          {step.expectedOutput}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const RunActionsCollapsible: React.FC<{
  actions: ParsedRunAction[]
  onRunWorkflow?: (idOrName: string, prompt?: string) => void
  onUseAgent?: (idOrName: string) => void
  onUseSquad?: (idOrName: string) => void
}> = ({ actions, onRunWorkflow, onUseAgent, onUseSquad }) => {
  if (!actions || actions.length === 0) return null
  return (
    <div className="my-1 space-y-1">
      {actions.map((act, idx) => {
        const targetLabel = act.targetName || act.targetId || 'Recurso'
        const typeLabel =
          act.targetType === 'workflow'
            ? 'Fluxo'
            : act.targetType === 'squad'
            ? 'Departamento'
            : 'Agente'
        return (
          <div
            key={idx}
            className="flex items-center justify-between gap-2 rounded-xl border border-zinc-800/80 bg-zinc-900/60 px-2.5 py-1.5 text-[11px] text-zinc-300"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <Zap className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span className="truncate">
                Acionando {typeLabel}: <strong className="text-zinc-100">{targetLabel}</strong>
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                if (act.targetType === 'workflow') {
                  onRunWorkflow?.(targetLabel, act.prompt)
                } else if (act.targetType === 'squad') {
                  onUseSquad?.(targetLabel)
                } else {
                  onUseAgent?.(targetLabel)
                }
              }}
              className="text-[10px] px-2 py-0.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-emerald-300 font-medium shrink-0 flex items-center gap-1 cursor-pointer"
            >
              <Play className="w-2.5 h-2.5 fill-current" />
              <span>Executar</span>
            </button>
          </div>
        )
      })}
    </div>
  )
}

export interface QuickPreset {
  label: string
  prompt: string
  category: string
}

export const MASTER_QUICK_PRESETS: QuickPreset[] = [
  { label: '🤖 Criar Agente Completo', prompt: 'Crie um agente especialista completo com avatar, finalidade, diretrizes, perguntas obrigatórias e pasta de entrega para: ', category: 'Multiagente' },
  { label: '🏢 Montar Departamento (Squad)', prompt: 'Monte um departamento completo com os agentes especialistas necessários e esteira colaborativa para: ', category: 'Multiagente' },
  { label: '⚡ Criar Fluxo de Trabalho', prompt: 'Crie um fluxo de trabalho visual completo no Flow Canvas (com entrada, agentes, condições e entrega) para: ', category: 'Flow' },
  { label: '🎯 Decompor em Tarefas', prompt: 'Analise o contexto atual e crie um plano de execução estruturado com tarefas acionáveis e subtarefas detalhadas.', category: 'Projetos' },
  { label: '🔗 Conexões no Vault', prompt: 'Analise o contexto e sugira conexões semânticas com outras ideias do cofre, indicando links bidirecionais [[...]].', category: 'Conhecimento' },
  { label: '🧩 Mapa Conceitual', prompt: 'Crie um mapa mental conceitual com as ideias centrais presentes neste contexto.', category: 'Visual' },
  { label: '📋 Resumo Executivo', prompt: 'Gere um resumo executivo em tópicos com os pontos mais importantes do contexto.', category: 'Síntese' },
  { label: '✨ Melhorar Redação', prompt: 'Reescreva e aprimore o texto do contexto com maior elegância, fluidez e clareza.', category: 'Escrita' }
]

export interface AgentConversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  specialtyId: string
  ruleMode?: string
  messages: ChatMessage[]
  linkedBoardId?: string
  workingNoteId?: string
  workingNoteTitle?: string
}

interface AiAssistantProps {
  vaultPath?: string
  currentNote?: Note
  allNotes: Note[]
  allFolders?: string[]
  onConnectNote: (targetTitle: string) => void
  onAddTag: (tag: string) => void
  onInsertSnippet?: (snippet: string) => void
  onCreateNote?: (folder?: string, initialTitle?: string, initialContent?: string, type?: NoteType) => Note | void
  onUpdateNote?: (note: Note) => void
  tasks?: TaskItem[]
  taskSettings?: TaskSettings
  activeBoardId?: string
  taskBoards?: TaskBoard[]
  onCreateTask?: (initialTitle?: string, initialData?: Partial<TaskItem>) => void
  onUpdateTask?: (task: TaskItem) => void
  onDeleteTask?: (taskId: string) => void
  onOpenTasks?: () => void
  teamAgents?: AgentProfileVersion[]
  multiAgentStore?: MultiAgentStoreState
  onUpdateAgentStore?: (nextStore: MultiAgentStoreState) => void
  onOpenTeamAgentsView?: () => void
  isConversationsOpen?: boolean
  onToggleConversations?: () => void
  onClose: () => void
}

export const AiAssistant: React.FC<AiAssistantProps> = ({
  vaultPath,
  currentNote,
  allNotes,
  allFolders = [],
  onConnectNote,
  onAddTag: _onAddTag,
  onInsertSnippet,
  onCreateNote,
  onUpdateNote,
  tasks,
  taskSettings,
  activeBoardId,
  taskBoards = [],
  onCreateTask,
  onUpdateTask,
  onDeleteTask,
  onOpenTasks,
  teamAgents = [],
  multiAgentStore,
  onUpdateAgentStore,
  onOpenTeamAgentsView,
  isConversationsOpen: externalConversationsOpen,
  onToggleConversations,
  onClose
}) => {
  const vaultKey = useMemo(() => (vaultPath ? encodeURIComponent(vaultPath).replace(/%/g, '_') : 'default'), [vaultPath])
  const storageKeyConversations = `pyrite_ai_conversations_v2_${vaultKey}`
  const legacyStorageKeyConversations = `pyrita_ai_conversations_v2_${vaultKey}`
  const storageKeyActiveConvId = `pyrite_ai_active_conv_id_${vaultKey}`
  const legacyStorageKeyActiveConvId = `pyrita_ai_active_conv_id_${vaultKey}`
  const effectiveNote = currentNote || allNotes[0] || {
    id: 'vault-root',
    title: 'Meu Vault',
    content: '',
    folder: 'Início',
    tags: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  }

  // Resizable width state with localStorage persistence
  const [panelWidth, setPanelWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('pyrite_ai_width') || localStorage.getItem('pyrita_ai_width')
      return saved ? Number(saved) : 380
    } catch {
      return 380
    }
  })
  const [isDragging, setIsDragging] = useState(false)

  // AI Configuration Modal & Active Provider State
  const [isSettingsOpen, setIsSettingsOpen] = useState(false)
  const [activeProvider, setActiveProvider] = useState<string>('openrouter')
  const [activeModel, setActiveModel] = useState<string>('google/gemini-2.5-flash')
  const [hasActiveKey, setHasActiveKey] = useState<boolean>(false)
  const [isMultimodalActive, setIsMultimodalActive] = useState<boolean>(true)
  const [isGenerating, setIsGenerating] = useState<boolean>(false)
  const [autoApplyEdits, setAutoApplyEdits] = useState<boolean>(() => {
    try {
      return localStorage.getItem('pyrite_ai_auto_apply_edits') === 'true'
    } catch {
      return false
    }
  })

  // Local conversations sidebar open state
  const [isLocalConversationsOpen, setIsLocalConversationsOpen] = useState<boolean>(false)
  const showConversationsSidebar = externalConversationsOpen ?? isLocalConversationsOpen

  // Renaming state for conversations
  const [editingConvId, setEditingConvId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')

  // Selected Team Agent or Squad in Global Chat (OpenBot Agent/Squad Switcher)
  const [selectedTeamAgentId, setSelectedTeamAgentId] = useState<string>(() => {
    try {
      return localStorage.getItem('pyrite_ai_selected_team_agent_id') || ''
    } catch {
      return ''
    }
  })
  const [selectedSquadId, setSelectedSquadId] = useState<string>(() => {
    try {
      return localStorage.getItem('pyrite_ai_selected_squad_id') || ''
    } catch {
      return ''
    }
  })
  const [isTeamAgentMenuOpen, setIsTeamAgentMenuOpen] = useState(false)
  const teamAgentMenuRef = useRef<HTMLDivElement | null>(null)
  const selectedTeamAgent = useMemo(
    () => teamAgents.find(a => a.id === selectedTeamAgentId) || null,
    [teamAgents, selectedTeamAgentId]
  )
  const selectedSquad = useMemo(
    () => (multiAgentStore?.teams || []).find(s => s.id === selectedSquadId) || null,
    [multiAgentStore?.teams, selectedSquadId]
  )

  // Ref sempre atualizado da store de multiagentes para evitar stale closure em chamadas assíncronas encadeadas
  const multiAgentStoreRef = useRef<MultiAgentStoreState | undefined>(multiAgentStore)
  multiAgentStoreRef.current = multiAgentStore

  const commitStoreUpdate = async (nextStore: MultiAgentStoreState): Promise<boolean> => {
    multiAgentStoreRef.current = nextStore
    if (!onUpdateAgentStore) return false
    const res = await Promise.resolve(onUpdateAgentStore(nextStore) as any)
    if (res && typeof res === 'object' && 'success' in res && !res.success) {
      setToastNotice(`⚠️ Falha ao salvar na base de agentes: ${res.error || 'erro desconhecido'}`)
      setTimeout(() => setToastNotice(null), 5000)
      return false
    }
    return true
  }

  // Feedback notifications for 1-click actions
  const [insertedNotice, setInsertedNotice] = useState<string | null>(null)
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null)
  const [toastNotice, setToastNotice] = useState<string | null>(null)
  const [executedTaskActions, setExecutedTaskActions] = useState<Record<string, boolean>>({})

  const navigateToTeamSection = (section: 'agents' | 'squads' | 'workflows', targetIdOrName?: string) => {
    let resolvedId = targetIdOrName
    const currentStore = multiAgentStoreRef.current || multiAgentStore
    if (targetIdOrName && currentStore) {
      const q = targetIdOrName.trim().toLowerCase()
      if (section === 'agents') {
        resolvedId =
          currentStore.agents.find(a => a.id.toLowerCase() === q || a.name.toLowerCase() === q)?.id ||
          resolvedId
      } else if (section === 'workflows') {
        resolvedId =
          (currentStore.workflows || []).find(w => w.id.toLowerCase() === q || w.name.toLowerCase() === q)?.id ||
          resolvedId
      } else if (section === 'squads') {
        resolvedId =
          (currentStore.teams || []).find(t => t.id.toLowerCase() === q || t.name.toLowerCase() === q)?.id ||
          resolvedId
      }
    }
    try {
      localStorage.setItem('pyrite_myteam_active_section', section)
      if (section === 'agents' && resolvedId) {
        localStorage.setItem('pyrite_myteam_selected_agent_id', resolvedId)
      } else if (section === 'workflows' && resolvedId) {
        localStorage.setItem('pyrite_myteam_selected_workflow_id', resolvedId)
      } else if (section === 'squads' && resolvedId) {
        localStorage.setItem('pyrite_myteam_selected_team_id', resolvedId)
      }
      window.dispatchEvent(
        new CustomEvent('pyrite-open-team-item', {
          detail: {
            section,
            agentId: section === 'agents' ? resolvedId : undefined,
            workflowId: section === 'workflows' ? resolvedId : undefined,
            teamId: section === 'squads' ? resolvedId : undefined
          }
        })
      )
    } catch {}
    onOpenTeamAgentsView?.()
  }

  const handleUseAgentInChat = (agentIdOrName: string) => {
    const storeToUse = multiAgentStoreRef.current || multiAgentStore
    if (!storeToUse?.agents) return
    const q = agentIdOrName.trim().toLowerCase()
    const found = storeToUse.agents.find(
      a => a.id.toLowerCase() === q || a.name.toLowerCase() === q || a.name.toLowerCase().includes(q)
    )
    if (found) {
      setSelectedTeamAgentId(found.id)
      setSelectedSquadId('')
      try {
        localStorage.setItem('pyrite_ai_selected_team_agent_id', found.id)
        localStorage.setItem('pyrite_ai_selected_squad_id', '')
      } catch {}
      setToastNotice(`🤖 Agente "${found.name}" ativado neste chat!`)
      setTimeout(() => setToastNotice(null), 3500)
      inputRef.current?.focus()
    }
  }

  const handleUseSquadInChat = (squadIdOrName: string) => {
    const storeToUse = multiAgentStoreRef.current || multiAgentStore
    if (!storeToUse?.teams) return
    const q = squadIdOrName.trim().toLowerCase()
    const found = storeToUse.teams.find(
      t => t.id.toLowerCase() === q || t.name.toLowerCase() === q || t.name.toLowerCase().includes(q)
    )
    if (found) {
      setSelectedSquadId(found.id)
      setSelectedTeamAgentId('')
      try {
        localStorage.setItem('pyrite_ai_selected_squad_id', found.id)
        localStorage.setItem('pyrite_ai_selected_team_agent_id', '')
      } catch {}
      setToastNotice(`👥 Departamento "${found.name}" ativado neste chat!`)
      setTimeout(() => setToastNotice(null), 3500)
      inputRef.current?.focus()
    }
  }

  const handleRunAgentOrSquadInChat = async (
    targetType: 'agent' | 'squad',
    targetIdOrName: string,
    customPrompt?: string,
    overrideStore?: MultiAgentStoreState
  ) => {
    const storeToUse = overrideStore || multiAgentStoreRef.current || multiAgentStore
    if (!storeToUse) return
    const q = targetIdOrName.trim().toLowerCase()

    const matchedTeam =
      targetType === 'squad'
        ? (storeToUse.teams || []).find(
            t => t.id.toLowerCase() === q || t.name.toLowerCase() === q || t.name.toLowerCase().includes(q)
          )
        : undefined

    const matchedAgent = matchedTeam
      ? storeToUse.agents.find(a => a.id === matchedTeam.coordinatorAgentId) || storeToUse.agents[0]
      : storeToUse.agents.find(
          a => a.id.toLowerCase() === q || a.name.toLowerCase() === q || a.name.toLowerCase().includes(q)
        )

    if (!matchedAgent) {
      setMessages(prev => [
        ...prev,
        {
          id: `run_err_${Date.now()}`,
          sender: 'ai',
          text: `⚠️ Não encontrei o ${targetType === 'squad' ? 'departamento' : 'agente'} **"${targetIdOrName}"** na sua equipe.`
        }
      ])
      return
    }

    if (matchedTeam) {
      handleUseSquadInChat(matchedTeam.id)
    } else {
      handleUseAgentInChat(matchedAgent.id)
    }

    if (!customPrompt || !customPrompt.trim()) return

    setIsGenerating(true)
    const runMsgId = `agent_run_${Date.now()}`
    setMessages(prev => [...prev, { id: runMsgId, sender: 'ai', text: 'Pensando...' }])

    try {
      const run = await executeAgentRun({
        agent: matchedAgent,
        allAgents: storeToUse.agents,
        allNotes,
        allProjects: storeToUse.projects || [],
        prompt: customPrompt,
        extraRequestNotes: isNoteContextActive && effectiveNote?.id ? [effectiveNote] : [],
        useTeamDelegation: Boolean(matchedTeam),
        teamDefinition: matchedTeam,
        memories: storeToUse.memories || [],
        isTestRun: false
      })
      const latest = multiAgentStoreRef.current || storeToUse
      await commitStoreUpdate({
        ...latest,
        runs: [run, ...(latest.runs || [])]
      })

      const outText =
        run.status === 'failed'
          ? `⚠️ **Falha ao executar ${matchedTeam ? matchedTeam.name : matchedAgent.name}:** ${run.error || 'Erro interno.'}`
          : run.draftContent ||
            run.changeSet?.operations[0]?.contentPreview ||
            `Execução concluída por **${matchedTeam ? matchedTeam.name : matchedAgent.name}**.`

      setMessages(prev => prev.map(m => (m.id === runMsgId ? { ...m, text: outText } : m)))
    } catch (err: any) {
      setMessages(prev =>
        prev.map(m =>
          m.id === runMsgId
            ? { ...m, text: `⚠️ **Erro ao executar:** ${err?.message || 'Falha interna.'}` }
            : m
        )
      )
    } finally {
      setIsGenerating(false)
    }
  }

  const handleRunWorkflowInChat = async (
    workflowIdOrName: string,
    customPrompt?: string,
    overrideStore?: MultiAgentStoreState
  ) => {
    const storeToUse = overrideStore || multiAgentStoreRef.current || multiAgentStore
    const workflowsList = storeToUse?.workflows || []
    const q = workflowIdOrName.trim().toLowerCase()
    const wf = workflowsList.find(
      w => w.id.toLowerCase() === q || w.name.toLowerCase() === q || w.name.toLowerCase().includes(q)
    )
    if (!wf) {
      const promptHint = customPrompt
        ? `Criar e executar o fluxo "${workflowIdOrName}": ${customPrompt}`
        : `Crie o fluxo "${workflowIdOrName}" e execute-o agora.`
      setMessages(prev => [
        ...prev,
        {
          id: `wf_missing_${Date.now()}`,
          sender: 'ai',
          text:
            `⚠️ O fluxo **"${workflowIdOrName}"** não foi encontrado salvo no seu Flow Canvas.\n\n` +
            `:::buttons [Deseja criar e executar agora?]\n` +
            `- ⚡ Criar e executar "${workflowIdOrName}" | ${promptHint}\n` +
            `:::`
        }
      ])
      setToastNotice(`⚠️ Fluxo "${workflowIdOrName}" não encontrado no Flow Canvas.`)
      setTimeout(() => setToastNotice(null), 4000)
      return
    }

    setIsGenerating(true)
    const runMsgId = `wf_run_${Date.now()}`
    setMessages(prev => [
      ...prev,
      { id: runMsgId, sender: 'ai', text: `Pensando...` }
    ])

    try {
      const wfRun = await executeWorkflowRun({
        workflow: wf,
        allAgents: storeToUse!.agents,
        allNotes,
        allProjects: storeToUse!.projects || [],
        prompt: customPrompt || `Executar fluxo "${wf.name}" na nota "${effectiveNote.title}"`,
        isTestRun: false
      })

      const latest = multiAgentStoreRef.current || storeToUse!
      await commitStoreUpdate({
        ...latest,
        runs: [wfRun, ...(latest.runs || [])]
      })

      const states = wfRun.workflowNodeStates || []
      const completedCount = states.filter(s => s.status === 'completed').length

      if (wfRun.status === 'failed' || wfRun.error) {
        const failedSteps = states
          .filter(s => s.status === 'failed')
          .map(s => `- **${s.label}**: ${s.outputSummary || s.output || 'falhou'}`)
          .join('\n')
        setMessages(prev =>
          prev.map(m =>
            m.id === runMsgId
              ? {
                  ...m,
                  text:
                    `⚠️ **Erro ao executar o fluxo "${wf.name}"** (${completedCount}/${wf.nodes.length} etapas concluídas):\n` +
                    `${wfRun.error || 'Falha durante a execução.'}` +
                    (failedSteps ? `\n\n${failedSteps}` : '')
                }
              : m
          )
        )
        setToastNotice(`⚠️ Fluxo "${wf.name}" falhou: ${wfRun.error || 'verifique o chat'}`)
        setTimeout(() => setToastNotice(null), 4500)
        return
      }

      if (wfRun.status === 'waiting_approval') {
        setMessages(prev =>
          prev.map(m =>
            m.id === runMsgId
              ? {
                  ...m,
                  text:
                    `> ⏸️ **Fluxo "${wf.name}" pausado aguardando aprovação** (${completedCount}/${wf.nodes.length} etapas)\n\n` +
                    `${wfRun.draftContent || 'Aprove a etapa pendente no Flow Canvas ou na barra superior para continuar.'}`
                }
              : m
          )
        )
        return
      }

      const createdNotesLinks = (wfRun.artifacts || [])
        .map(a => `- 📝 [[${a.title}]] *(pasta: ${a.folder})*`)
        .join('\n')
      const summaryMd =
        wfRun.draftContent ||
        `Fluxo **${wf.name}** executado com sucesso (${completedCount}/${wf.nodes.length} etapas concluídas).`

      setMessages(prev =>
        prev.map(m =>
          m.id === runMsgId
            ? {
                ...m,
                text:
                  `> ⚡ **Fluxo "${wf.name}" executado no chat (${completedCount}/${wf.nodes.length} etapas concluídas)**\n\n` +
                  (createdNotesLinks ? `**Entregas salvas no cofre:**\n${createdNotesLinks}\n\n---\n\n` : '') +
                  summaryMd
              }
            : m
        )
      )
      setToastNotice(`⚡ Fluxo "${wf.name}" concluído com sucesso!`)
      setTimeout(() => setToastNotice(null), 4000)
    } catch (err: any) {
      setMessages(prev =>
        prev.map(m =>
          m.id === runMsgId
            ? {
                ...m,
                text: `⚠️ **Falha ao executar o fluxo "${wf.name}":** ${err?.message || 'Erro interno.'}`
              }
            : m
        )
      )
    } finally {
      setIsGenerating(false)
    }
  }

  const handleExecuteTaskAction = (act: ParsedTaskAction, key: string) => {
    if (act.action === 'delete' && onDeleteTask) {
      const existing = tasks?.find(t => t.title.toLowerCase() === act.title.toLowerCase())
      if (existing) {
        onDeleteTask(existing.id)
        setExecutedTaskActions(prev => ({ ...prev, [key]: true }))
        return
      }
    }

    if (act.action === 'update' && onUpdateTask) {
      const existing = tasks?.find(t => t.title.toLowerCase() === act.title.toLowerCase())
      if (existing) {
        onUpdateTask({
          ...existing,
          priority: (act.priority as any) || existing.priority,
          deadline: act.deadline || existing.deadline,
          tags: act.tags?.length ? act.tags : existing.tags,
          description: act.description || existing.description,
          updatedAt: Date.now()
        })
        setExecutedTaskActions(prev => ({ ...prev, [key]: true }))
        return
      }
    }

    if (!onCreateTask) return
    const subtasksList: SubTask[] = (act.subtasks || []).map(stTitle => ({
      id: 'st_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6),
      title: stTitle,
      completed: false,
      createdAt: Date.now()
    }))

    const targetBoardId = act.boardId || activeConversation?.linkedBoardId || activeBoardId || 'default'
    onCreateTask(act.title, {
      priority: (act.priority as any) || 'medium',
      deadline: act.deadline,
      tags: act.tags || [],
      subtasks: subtasksList,
      description: act.description || '',
      boardId: targetBoardId
    })

    setExecutedTaskActions(prev => ({ ...prev, [key]: true }))
  }

  // Context Selection States (Note, Folder & Additional Tagged Notes)
  const [isNoteContextActive, setIsNoteContextActive] = useState<boolean>(true)
  const [selectedFolderContext, setSelectedFolderContext] = useState<string | null>(null)
  const [isFolderPickerOpen, setIsFolderPickerOpen] = useState(false)
  const [extraContextNotes, setExtraContextNotes] = useState<Note[]>([])

  // Autocomplete / Search Popups for '/' (skills) and '@' (notes)
  const [slashSearchOpen, setSlashSearchOpen] = useState(false)
  const [slashQuery, setSlashQuery] = useState('')
  const [atSearchOpen, setAtSearchOpen] = useState(false)
  const [atQuery, setAtQuery] = useState('')

  // Audio Recording State for Multimodal Models
  const [isRecording, setIsRecording] = useState(false)
  const [recordingSeconds, setRecordingSeconds] = useState(0)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const audioChunksRef = useRef<Blob[]>([])
  const recordingTimerRef = useRef<any>(null)

  const boardMenuRef = useRef<HTMLDivElement | null>(null)
  const folderPickerRef = useRef<HTMLDivElement | null>(null)
  const folderPopupRef = useRef<HTMLDivElement | null>(null)
  const [completionIndex, setCompletionIndex] = useState(0)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  const createDefaultConversation = (id = `conv_${Date.now()}`): AgentConversation => ({
    id,
    title: 'Conversa Inicial',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    specialtyId: 'architect',
    ruleMode: 'analyst',
    messages: [
      {
        id: 'm1',
        sender: 'ai',
        text: `Olá! Sou o **Agente de IA do Pyrite**.\n\nEstou pronto para analisar sua nota ativa e pastas selecionadas com raciocínio profundo.`
      }
    ]
  })

  // Tracks which vaultPath has finished hydrating from disk so switching vaults never overwrites the new vault with stale state
  const hydratedChatsVaultRef = useRef<string | null>(null)

  // Conversations History State with vault-local disk persistence (<vault>/.pyrite/ai-chats.json) + localStorage fallback
  const [conversations, setConversations] = useState<AgentConversation[]>(() => {
    try {
      const saved = localStorage.getItem(storageKeyConversations) || localStorage.getItem(legacyStorageKeyConversations) || (vaultKey === 'default' ? (localStorage.getItem('pyrite_ai_conversations_v2') || localStorage.getItem('pyrita_ai_conversations_v2')) : null)
      if (saved) {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed) && parsed.length > 0) return parsed
      }
    } catch {}
    return [createDefaultConversation('conv_initial')]
  })

  const [activeConversationId, setActiveConversationId] = useState<string>(() => {
    try {
      const savedId = localStorage.getItem(storageKeyActiveConvId) || localStorage.getItem(legacyStorageKeyActiveConvId) || (vaultKey === 'default' ? (localStorage.getItem('pyrite_ai_active_conv_id') || localStorage.getItem('pyrita_ai_active_conv_id')) : null)
      return savedId || conversations[0]?.id || 'conv_initial'
    } catch {
      return conversations[0]?.id || 'conv_initial'
    }
  })

  // Hydrate conversations from <vault>/.pyrite/ai-chats.json when mounting or switching vaults
  useEffect(() => {
    let cancelled = false
    const currentVaultKey = vaultPath || 'default'
    hydratedChatsVaultRef.current = null

    const loadVaultConversations = async () => {
      // 1. In Electron, prioritize <vault>/.pyrite/ai-chats.json
      if (vaultPath && typeof window !== 'undefined' && window.electronAPI?.isElectron && window.electronAPI.readVaultData) {
        try {
          const diskDoc = await window.electronAPI.readVaultData<{
            version?: number
            activeConversationId?: string
            conversations?: AgentConversation[]
          }>(vaultPath, 'ai-chats')
          if (cancelled) return
          if (diskDoc && Array.isArray(diskDoc.conversations) && diskDoc.conversations.length > 0) {
            setConversations(diskDoc.conversations)
            setActiveConversationId(diskDoc.activeConversationId || diskDoc.conversations[0].id)
            hydratedChatsVaultRef.current = currentVaultKey
            return
          }
        } catch (err) {
          console.warn('[AiAssistant] Falha ao ler .pyrite/ai-chats.json:', err)
        }
      }

      if (cancelled) return

      // 2. Legacy localStorage migration for this exact vault path
      try {
        const saved = localStorage.getItem(storageKeyConversations) || localStorage.getItem(legacyStorageKeyConversations) || (vaultKey === 'default' ? (localStorage.getItem('pyrite_ai_conversations_v2') || localStorage.getItem('pyrita_ai_conversations_v2')) : null)
        if (saved) {
          const parsed = JSON.parse(saved)
          if (Array.isArray(parsed) && parsed.length > 0) {
            const savedId = localStorage.getItem(storageKeyActiveConvId) || localStorage.getItem(legacyStorageKeyActiveConvId) || (vaultKey === 'default' ? (localStorage.getItem('pyrite_ai_active_conv_id') || localStorage.getItem('pyrita_ai_active_conv_id')) : null)
            const resolvedActiveId = savedId || parsed[0].id
            setConversations(parsed)
            setActiveConversationId(resolvedActiveId)
            hydratedChatsVaultRef.current = currentVaultKey
            // Migrate legacy chats immediately into <vault>/.pyrite/ai-chats.json
            if (vaultPath && window.electronAPI?.isElectron && window.electronAPI.writeVaultData) {
              window.electronAPI.writeVaultData(vaultPath, 'ai-chats', {
                version: 1,
                activeConversationId: resolvedActiveId,
                conversations: parsed,
                updatedAt: Date.now()
              }).catch(() => {})
            }
            return
          }
        }
      } catch {}

      const fresh = createDefaultConversation()
      setConversations([fresh])
      setActiveConversationId(fresh.id)
      hydratedChatsVaultRef.current = currentVaultKey
    }

    void loadVaultConversations()
    return () => {
      cancelled = true
    }
  }, [vaultPath, storageKeyConversations, legacyStorageKeyConversations, storageKeyActiveConvId, legacyStorageKeyActiveConvId, vaultKey])

  // Synchronize active conversation with messages state
  const activeConversation = useMemo(() => {
    return conversations.find(c => c.id === activeConversationId) || conversations[0]
  }, [conversations, activeConversationId])

  const [isBoardMenuOpen, setIsBoardMenuOpen] = useState(false)

  const handleSetLinkedBoardId = (boardId: string | undefined) => {
    setConversations(prev =>
      prev.map(c => (c.id === activeConversationId ? { ...c, linkedBoardId: boardId, updatedAt: Date.now() } : c))
    )
  }

  const handleSetWorkingNote = (noteId: string | undefined, noteTitle?: string) => {
    setConversations(prev =>
      prev.map(c => (c.id === activeConversationId
        ? { ...c, workingNoteId: noteId, workingNoteTitle: noteTitle, updatedAt: Date.now() }
        : c))
    )
  }

  // Note created or actively worked on in this conversation (takes precedence over reference notes opened on screen)
  const workingNote = useMemo(() => {
    if (!activeConversation?.workingNoteId && !activeConversation?.workingNoteTitle) return null
    if (activeConversation.workingNoteId) {
      const byId = allNotes.find(n => n.id === activeConversation.workingNoteId)
      if (byId) return byId
    }
    if (activeConversation.workingNoteTitle) {
      const byTitle = allNotes.find(n => n.title.toLowerCase() === activeConversation.workingNoteTitle!.toLowerCase())
      if (byTitle) return byTitle
    }
    return null
  }, [activeConversation?.workingNoteId, activeConversation?.workingNoteTitle, allNotes])

  const primaryEditableNote = workingNote || effectiveNote

  const effectiveBoardId = activeConversation?.linkedBoardId || activeBoardId || 'default'
  const currentLinkedBoard = useMemo(() => {
    return taskBoards.find(b => b.id === effectiveBoardId)
  }, [taskBoards, effectiveBoardId])

  const messages = activeConversation?.messages || []

  const chatFeedRef = useRef<HTMLDivElement | null>(null)
  const messagesEndRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef<boolean>(true)

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    if (chatFeedRef.current) {
      chatFeedRef.current.scrollTo({
        top: chatFeedRef.current.scrollHeight,
        behavior
      })
    } else if (messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior, block: 'end' })
    }
  }, [])

  const handleChatScroll = () => {
    if (!chatFeedRef.current) return
    const { scrollTop, scrollHeight, clientHeight } = chatFeedRef.current
    isNearBottomRef.current = scrollHeight - scrollTop - clientHeight < 150
  }

  // Scroll immediately to bottom on mount and when conversation is selected/opened
  useEffect(() => {
    isNearBottomRef.current = true
    const scrollInstant = () => {
      scrollToBottom('auto')
    }
    scrollInstant()
    const raf = requestAnimationFrame(scrollInstant)
    const t1 = setTimeout(scrollInstant, 50)
    const t2 = setTimeout(scrollInstant, 150)
    const t3 = setTimeout(scrollInstant, 300)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(t1)
      clearTimeout(t2)
      clearTimeout(t3)
    }
  }, [activeConversationId, scrollToBottom])

  // Follow stream/messages smoothly when updated or generating
  useEffect(() => {
    if (chatFeedRef.current && (isNearBottomRef.current || isGenerating)) {
      chatFeedRef.current.scrollTop = chatFeedRef.current.scrollHeight
    }
  }, [messages, isGenerating])

  // Content resize and DOM mutation auto-scroll tracker
  useEffect(() => {
    const el = chatFeedRef.current
    if (!el) return

    const handleResize = () => {
      if (isNearBottomRef.current || isGenerating) {
        el.scrollTop = el.scrollHeight
      }
    }

    const observer = new ResizeObserver(handleResize)
    observer.observe(el)

    const mutationObserver = new MutationObserver(handleResize)
    mutationObserver.observe(el, { childList: true, subtree: true, characterData: true })

    return () => {
      observer.disconnect()
      mutationObserver.disconnect()
    }
  }, [isGenerating])

  const setMessages = (updateFn: (prev: ChatMessage[]) => ChatMessage[]) => {
    setConversations(prevConvs => {
      return prevConvs.map(c => {
        if (c.id === activeConversationId) {
          const newMessages = updateFn(c.messages)
          return {
            ...c,
            messages: newMessages,
            updatedAt: Date.now()
          }
        }
        return c
      })
    })
  }

  // Persist conversations to <vault>/.pyrite/ai-chats.json (and localStorage cache)
  useEffect(() => {
    const currentVaultKey = vaultPath || 'default'
    if (hydratedChatsVaultRef.current !== currentVaultKey) return
    try {
      localStorage.setItem(storageKeyConversations, JSON.stringify(conversations))
      localStorage.setItem(storageKeyActiveConvId, activeConversationId)
    } catch (err) {
      console.error('Failed to save conversations to localStorage:', err)
    }
    if (vaultPath && typeof window !== 'undefined' && window.electronAPI?.isElectron && window.electronAPI.writeVaultData) {
      window.electronAPI.writeVaultData(vaultPath, 'ai-chats', {
        version: 1,
        activeConversationId,
        conversations,
        updatedAt: Date.now()
      }).catch(err => {
        console.warn('[AiAssistant] Falha ao gravar .pyrite/ai-chats.json:', err)
      })
    }
  }, [conversations, activeConversationId, vaultPath, storageKeyConversations, storageKeyActiveConvId])

  // New Conversation Creator
  const handleStartNewConversation = () => {
    const newConv: AgentConversation = {
      id: `conv_${Date.now()}`,
      title: 'Nova Conversa',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      specialtyId: selectedTeamAgentId || 'master',
      messages: [
        {
          id: `msg_${Date.now()}`,
          sender: 'ai',
          text: `Olá! Sou o Assistente Mestre do Pyrite. Como posso ajudar você agora? Digite uma pergunta, peça para criar ou editar notas, gerenciar tarefas, criar agentes ou fluxos visuais, use \`/\` para skills ou \`@\` para somar notas ao contexto.`
        }
      ]
    }
    setConversations(prev => [newConv, ...prev])
    setActiveConversationId(newConv.id)
    if (onToggleConversations && externalConversationsOpen) {
      onToggleConversations()
    } else {
      setIsLocalConversationsOpen(false)
    }
  }

  const handleDeleteConversation = (convId: string, e: React.MouseEvent) => {
    e.stopPropagation()
    setConversations(prev => {
      const remaining = prev.filter(c => c.id !== convId)
      if (remaining.length === 0) {
        const fresh: AgentConversation = {
          id: `conv_${Date.now()}`,
          title: 'Nova Conversa',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          specialtyId: selectedTeamAgentId || 'master',
          messages: [
            {
              id: `msg_${Date.now()}`,
              sender: 'ai',
              text: `Conversas anteriores excluídas. Iniciando novo chat.`
            }
          ]
        }
        setActiveConversationId(fresh.id)
        return [fresh]
      }
      if (activeConversationId === convId) {
        setActiveConversationId(remaining[0].id)
      }
      return remaining
    })
  }

  const handleStartRename = (conv: AgentConversation, e: React.MouseEvent) => {
    e.stopPropagation()
    setEditingConvId(conv.id)
    setEditingTitle(conv.title)
  }

  const handleSaveRename = (convId: string, e?: React.FormEvent | React.MouseEvent) => {
    if (e) e.stopPropagation()
    if (editingTitle.trim()) {
      setConversations(prev => prev.map(c => c.id === convId ? { ...c, title: editingTitle.trim() } : c))
    }
    setEditingConvId(null)
  }

  // Compute all available folders with note counts (including empty folders from vault)
  const folderList = useMemo(() => {
    return getAllKnownFolders(allNotes, allFolders)
  }, [allNotes, allFolders])

  // Click outside listener for dropdown popovers
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (teamAgentMenuRef.current && !teamAgentMenuRef.current.contains(e.target as Node)) {
        setIsTeamAgentMenuOpen(false)
      }
      if (boardMenuRef.current && !boardMenuRef.current.contains(e.target as Node)) {
        setIsBoardMenuOpen(false)
      }
      if (folderPickerRef.current && !folderPickerRef.current.contains(e.target as Node) && !folderPopupRef.current?.contains(e.target as Node)) {
        setIsFolderPickerOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // Refresh AI configuration from Electron safeStorage
  const refreshAiConfig = async () => {
    try {
      setAutoApplyEdits(localStorage.getItem('pyrite_ai_auto_apply_edits') === 'true')
    } catch {}
    if (!window.electronAPI?.aiGetAllConfigs) return
    try {
      const data = await window.electronAPI.aiGetAllConfigs()
      const p = (data.activeProvider || 'openrouter').toLowerCase()
      setActiveProvider(p)
      const pConfig = data.providers?.[p]
      if (pConfig) {
        setActiveModel(pConfig.model || 'google/gemini-2.5-flash')
        setHasActiveKey(p === 'ollama' ? true : !!pConfig.hasKey)
        setIsMultimodalActive(pConfig.multimodal !== undefined ? !!pConfig.multimodal : true)
      }
    } catch (err) {
      console.error('Failed to load AI config:', err)
    }
  }

  useEffect(() => {
    refreshAiConfig()
  }, [])

  const [input, setInput] = useState('')
  const [conversationFilter, setConversationFilter] = useState('')

  // Drag handler to resize chat width
  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault()
    setIsDragging(true)
    const startX = e.clientX
    const startWidth = panelWidth

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const deltaX = moveEvent.clientX - startX
      const newWidth = Math.min(800, Math.max(290, startWidth + deltaX))
      setPanelWidth(newWidth)
    }

    const handleMouseUp = (upEvent: MouseEvent) => {
      setIsDragging(false)
      const deltaX = upEvent.clientX - startX
      const finalWidth = Math.min(800, Math.max(290, startWidth + deltaX))
      try {
        localStorage.setItem('pyrite_ai_width', String(finalWidth))
      } catch {}
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
  }

  // Audio Recording Handlers
  const handleStartAudioRecording = async () => {
    if (isRecording) return
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mediaRecorder = new MediaRecorder(stream)
      mediaRecorderRef.current = mediaRecorder
      audioChunksRef.current = []

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data)
        }
      }

      mediaRecorder.onstop = async () => {
        const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/wav' })
        stream.getTracks().forEach(t => t.stop())

        const reader = new FileReader()
        reader.readAsDataURL(audioBlob)
        reader.onloadend = () => {
          const result = reader.result as string
          const base64Data = result.includes(',') ? result.split(',')[1] : result
          executePrompt('', base64Data)
        }
      }

      mediaRecorder.start()
      setIsRecording(true)
      setRecordingSeconds(0)

      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds(s => s + 1)
      }, 1000)
    } catch (err: any) {
      console.error('Audio recording failed:', err)
      alert('Não foi possível acessar o microfone: ' + (err.message || 'Permissão negada.'))
    }
  }

  const handleStopAudioRecording = () => {
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current)
      recordingTimerRef.current = null
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop()
    }
    setIsRecording(false)
  }

  const handleCancelAudioRecording = () => {
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current)
      recordingTimerRef.current = null
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.onstop = null
      mediaRecorderRef.current.stop()
      mediaRecorderRef.current.stream.getTracks().forEach(t => t.stop())
    }
    audioChunksRef.current = []
    setIsRecording(false)
  }

  // Input change handler supporting `/` (skills) and `@` (notes context)
  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value
    setInput(val)
    setCompletionIndex(0)

    // Check for trailing `@query`
    const atMatch = val.match(/@([a-zA-Z0-9\u00C0-\u017F\s_-]*)$/)
    if (atMatch) {
      setAtQuery(atMatch[1].trim())
      setAtSearchOpen(true)
      setSlashSearchOpen(false)
      return
    } else {
      setAtSearchOpen(false)
    }

    // Check for leading `/query`
    const slashMatch = val.match(/^\/([a-zA-Z0-9\u00C0-\u017F\s_-]*)$/)
    if (slashMatch) {
      setSlashQuery(slashMatch[1].trim())
      setSlashSearchOpen(true)
      setAtSearchOpen(false)
      return
    } else {
      setSlashSearchOpen(false)
    }
  }

  // Select an `@` note to inject into context
  const handleSelectAtNote = (note: Note) => {
    if (!extraContextNotes.some(n => n.id === note.id)) {
      setExtraContextNotes(prev => [...prev, note])
    }
    const cleaned = input.replace(/@([a-zA-Z0-9\u00C0-\u017F\s_-]*)$/, '').trim()
    setInput(cleaned)
    setAtSearchOpen(false)
    inputRef.current?.focus()
  }

  // Select a `/` skill or preset to run
  const handleSelectSlashItem = (promptText: string) => {
    setInput(promptText + '\n\n')
    setSlashSearchOpen(false)
    inputRef.current?.focus()
  }

  // Resolve target note accurately by ID first, then exact title, then workingNote, then effectiveNote
  const resolveEditTargetNote = (edit: NoteEditAction): Note => {
    if (edit.targetNoteId) {
      const byId = allNotes.find(n => n.id === edit.targetNoteId)
      if (byId) return byId
    }
    if (edit.targetTitle) {
      const byTitle = allNotes.find(n => n.title.toLowerCase() === edit.targetTitle.toLowerCase())
      if (byTitle) return byTitle
    }
    return primaryEditableNote
  }

  // Handler to apply proposed edit from DiffProposalCard (always snapshots version history first!)
  const handleApplyProposedEdit = (messageId: string, edit: NoteEditAction) => {
    if (!onUpdateNote) return

    const target = resolveEditTargetNote(edit)
    let newContent = target.content

    if (edit.type === 'patch') {
      const patchRes = applyPatches(target.content, edit.patches)
      newContent = patchRes.newContent
    } else if (edit.type === 'replace' && edit.replaceContent !== undefined) {
      newContent = edit.replaceContent
    }

    const isHtml = target.type === 'html' || target.filePath?.endsWith('.html') || target.filePath?.endsWith('.htm') || /<!DOCTYPE\s+html|<html/i.test(newContent)
    const isMind = !isHtml && (target.type === 'mindmap' || isMindMapContent(target.content) || isMindMapContent(newContent))

    const finalContent = isHtml
      ? sanitizeHtmlContent(newContent)
      : isMind
      ? serializeMindMapDocument(parseMindMapDocument(newContent, target.title))
      : newContent

    // Save snapshot BEFORE applying AI edit so user can always undo or restore from History!
    const snapshot = saveNoteVersion(
      target,
      edit.type === 'replace' ? 'ai-before-replace' : 'ai-before-edit',
      edit.type === 'replace' ? 'Antes de substituição da IA' : 'Antes de edição cirúrgica da IA'
    )

    onUpdateNote({
      ...target,
      content: finalContent,
      type: isHtml ? 'html' : isMind ? 'mindmap' : target.type,
      updatedAt: Date.now()
    })

    // Remember this note as the working note of the conversation
    handleSetWorkingNote(target.id, target.title)

    setMessages(prev => prev.map(m => {
      if (m.id === messageId && m.proposedEdit) {
        return {
          ...m,
          proposedEdit: {
            ...m.proposedEdit,
            targetNoteId: target.id,
            targetTitle: target.title,
            applied: true,
            appliedAt: Date.now(),
            discarded: false,
            undone: false,
            snapshotId: snapshot?.id
          }
        }
      }
      return m
    }))

    const label = isHtml ? 'Arquivo HTML' : isMind ? 'Mapa Mental' : 'Nota'
    setToastNotice(`✨ ${label} "${target.title}" atualizado! (Backup salvo no Histórico)`)
    setTimeout(() => setToastNotice(null), 4000)
  }

  // Handler to undo an applied AI edit in 1 click using its saved snapshot
  const handleUndoProposedEdit = (messageId: string, edit: NoteEditAction) => {
    if (!onUpdateNote || !edit.snapshotId) return
    const target = resolveEditTargetNote(edit)
    const snapshot = getNoteVersionById(target.id, edit.snapshotId)
    if (!snapshot) {
      setToastNotice(`⚠️ Não foi possível localizar o backup para "${target.title}".`)
      setTimeout(() => setToastNotice(null), 4000)
      return
    }

    // Save current version before undoing too
    saveNoteVersion(target, 'before-restore', 'Antes de desfazer edição da IA')

    onUpdateNote({
      ...target,
      content: snapshot.content,
      updatedAt: Date.now()
    })

    setMessages(prev => prev.map(m => {
      if (m.id === messageId && m.proposedEdit) {
        return {
          ...m,
          proposedEdit: {
            ...m.proposedEdit,
            applied: false,
            undone: true
          }
        }
      }
      return m
    }))

    setToastNotice(`↩️ Alteração desfeita! "${target.title}" restaurada para a versão anterior.`)
    setTimeout(() => setToastNotice(null), 4500)
  }

  // Handler to switch the target note of a pending proposal before applying
  const handleChangeProposedEditTarget = (messageId: string, note: Note) => {
    setMessages(prev => prev.map(m => {
      if (m.id === messageId && m.proposedEdit) {
        return {
          ...m,
          proposedEdit: {
            ...m.proposedEdit,
            targetNoteId: note.id,
            targetTitle: note.title,
            targetType: note.type || 'note'
          }
        }
      }
      return m
    }))
    handleSetWorkingNote(note.id, note.title)
  }

  // Handler to discard proposed edit
  const handleDiscardProposedEdit = (messageId: string) => {
    setMessages(prev => prev.map(m => {
      if (m.id === messageId && m.proposedEdit) {
        return {
          ...m,
          proposedEdit: {
            ...m.proposedEdit,
            discarded: true
          }
        }
      }
      return m
    }))
  }

  // Interactive Vault Chat with Real LLM, Context Injection & Canvas Auto-Update
  const executePrompt = async (raw: string, audioBase64?: string) => {
    if ((!raw.trim() && !audioBase64) || isGenerating) return

    // Auto-name conversation on first user prompt if still default
    if (activeConversation.title === 'Nova Conversa' || activeConversation.title === 'Conversa Inicial') {
      const derivedTitle = raw.replace(/^[#@/\s]+/, '').slice(0, 30).trim() || (audioBase64 ? 'Mensagem de Áudio' : 'Conversa')
      setConversations(prev => prev.map(c => c.id === activeConversationId ? { ...c, title: derivedTitle } : c))
    }

    const userDisplayText = audioBase64
      ? (raw.trim() ? `🎙️ [Áudio]: ${raw.trim()}` : `🎙️ Mensagem de Áudio (${recordingSeconds || 2}s)`)
      : raw

    const userMsg: ChatMessage = {
      id: `msg_${Date.now()}`,
      sender: 'user',
      text: userDisplayText,
      isAudio: !!audioBase64
    }
    setMessages(prev => [...prev, userMsg])
    scrollToBottom('auto')

    // If an API key is configured (or ollama active) and Electron AI is available, execute real LLM call
    if (window.electronAPI?.aiChat && (hasActiveKey || activeProvider === 'ollama')) {
      setIsGenerating(true)
      const loadingId = `loading_${Date.now()}`
      setMessages(prev => [...prev, { id: loadingId, sender: 'ai', text: 'Pensando...' }])

      try {
        let contextBlock = ''

        // 1. Primary Working Note Context (note created/worked on in this conversation, or currently active note)
        const targetNoteForContext = primaryEditableNote
        const hasDistinctScreenNote = Boolean(workingNote && effectiveNote && workingNote.id !== effectiveNote.id)

        if (isNoteContextActive && targetNoteForContext) {
          const roleHeader = workingNote
            ? '🎯 NOTA DE TRABALHO DESTA CONVERSA (CRIADA/EDITADA POR VOCÊ — ALVO PRINCIPAL DE EDIÇÃO)'
            : '🎯 NOTA ATIVA PRINCIPAL EM CONTEXTO (ALVO PRINCIPAL DE EDIÇÃO)'

          if (targetNoteForContext.type === 'mindmap' || isMindMapContent(targetNoteForContext.content)) {
            const mindMapDoc = parseMindMapDocument(targetNoteForContext.content, targetNoteForContext.title)
            const outline = mindMapToMarkdownOutline(mindMapDoc)
            contextBlock += `\n### ${roleHeader} (MAPA MENTAL INTERATIVO):
Título: "${targetNoteForContext.title}"
Pasta: ${targetNoteForContext.folder || 'Início'}
Tags: ${targetNoteForContext.tags?.join(', ') || 'mindmap'}
Tipo: Mapa Mental (Mind Map)
Estrutura Atual do Mapa em Formato Hierárquico:
---
${outline}
---
🚨 INSTRUÇÃO OBRIGATÓRIA PARA EDIÇÃO DESTE MAPA MENTAL:
- Quando o usuário solicitar para adicionar tópicos, criar etapas, novos ramos, organizar ou expandir este mapa, você DEVE gerar a versão completa atualizada dentro do bloco:
  <<<REPLACE_NOTE target="${targetNoteForContext.title}">>>
  # ${cleanNodeTitle(targetNoteForContext.title)}
  ## 1ª Etapa (Ramo Principal)
    - 2ª Etapa (Subtópico)
      - 3ª Etapa (Detalhe/Ação)
  <<<END_REPLACE_NOTE>>>
- TABELA DE CORRESPONDÊNCIA DE ETAPAS:
  * NÓ INICIAL (Centro do Mapa)  -> 1 hashtag: # Tópico Central
  * 1ª ETAPA após o centro        -> 2 hashtags: ## Ramo Principal (OU traço sem recuo: - Ramo Principal)
  * 2ª ETAPA (Subtópicos)         -> 2 espaços de recuo:   - Subtópico (OU 3 hashtags: ### Subtópico)
  * 3ª ETAPA (Detalhes/Ações)     -> 4 espaços de recuo:     - Detalhe (OU 4 hashtags: #### Detalhe)
- REGRAS VITAIS DE SINTAXE:
  * NUNCA use 3 hashtags ('###') na 1ª etapa após o centro! O nó central já é '#'. A 1ª etapa após o centro é '##' (2 hashtags) ou '-'.
  * NUNCA misture traço com hashtag (ex: NUNCA faça '- ### Título' ou '* ### Título'). Se usar traço, escreva texto limpo: '- Título'.
  * NUNCA use asteriscos para definir etapas (ex: NUNCA faça '** Etapa' ou '*** Detalhe') e NUNCA use negrito ('**Título**').
  * Mantenha o '# Tópico Central' e a estrutura que o usuário já tinha, anexando as novas etapas nos ramos corretos.\n`
          } else if (targetNoteForContext.type === 'html' || targetNoteForContext.filePath?.endsWith('.html') || targetNoteForContext.filePath?.endsWith('.htm')) {
            contextBlock += `\n### ${roleHeader} (DOCUMENTO WEB INTERATIVO):
Título: "${targetNoteForContext.title}"
Arquivo: ${targetNoteForContext.filePath || `${targetNoteForContext.title}.html`}
Pasta: ${targetNoteForContext.folder || 'Início'}
Tags: ${targetNoteForContext.tags?.join(', ') || 'html, web'}
Tipo: Documento HTML5 (Renderizado em tempo real no app)
Código-Fonte Atual:
---
${targetNoteForContext.content || '<!-- Documento HTML vazio -->'}
---
🚨 REGRAS DE OURO PARA EDIÇÃO DESTE ARQUIVO HTML:
1. O alvo principal das edições desta conversa é "${targetNoteForContext.title}".
2. PREFIRA SEMPRE EDIÇÃO CIRÚRGICA <<<PATCH_NOTE>>> (economiza tokens e edita apenas onde necessário):
   Para alterar textos, tags, botões, classes Tailwind, CSS, funções JS ou adicionar trechos pontuais, use:
   <<<PATCH_NOTE target="${targetNoteForContext.title}">>>
   <<<<<<< SEARCH
   trecho exato do código HTML existente
   =======
   novo trecho modificado
   >>>>>>>
   <<<END_PATCH_NOTE>>>
   Você pode incluir múltiplos blocos SEARCH / REPLACE dentro do mesmo <<<PATCH_NOTE>>> para editar diferentes partes.
3. Se o usuário pedir para reescrever toda a página do zero, criar um layout totalmente novo ou reestruturar o documento inteiro, use o código completo dentro do bloco:
   <<<REPLACE_NOTE target="${targetNoteForContext.title}">>>
   <!DOCTYPE html>
   <html lang="pt-BR">
   ... (código HTML completo)
   </html>
   <<<END_REPLACE_NOTE>>>
4. REGRA CRÍTICA DE CONTEÚDO:
   - NUNCA insira explicações, saudações ou comentários conversacionais dentro ou antes dos blocos <<<PATCH_NOTE>>> ou <<<REPLACE_NOTE>>> (qualquer texto fora de tags aparece na tela do projeto do usuário!).
   - NUNCA envolva o código em crases markdown (\`\`\`html) dentro dos blocos.
   - Suas explicações amigáveis sobre o que você alterou devem ficar SEMPRE FORA dos blocos, no chat.
5. O Pyrite detectará as alterações, salvará o arquivo e atualizará a visualização em tempo real!\n`
          } else {
            contextBlock += `\n### ${roleHeader}:
Título: "${targetNoteForContext.title}"
Pasta: ${targetNoteForContext.folder || 'Início'}
Tags: ${targetNoteForContext.tags?.join(', ') || 'nenhuma'}
Conteúdo da nota:
---
${targetNoteForContext.content || '(nota vazia)'}
---
🚨 INSTRUÇÕES MANDATÓRIAS PARA ALTERAR, EDITAR OU INSERIR CONTEÚDO NESTA NOTA:
1. NUNCA jogue o texto modificado nem reescreva a nota toda solta no chat!
2. SEMPRE aplique melhorias e edições na NOTA DE TRABALHO ("${targetNoteForContext.title}"), e NUNCA sobrescreva notas de referência/contexto salvo se o usuário pedir explicitamente pelo nome delas.
3. Para alterações pontuais, correções, acréscimos de tópicos, mudanças de parágrafo ou inserções cirúrgicas:
   USE O BLOCO CIRÚRGICO <<<PATCH_NOTE>>> com SEARCH / REPLACE:
   <<<PATCH_NOTE target="${targetNoteForContext.title}">>>
   <<<<<<< SEARCH
   trecho exato do texto da nota que será modificado
   =======
   novo trecho com as alterações aplicadas
   >>>>>>>
   <<<END_PATCH_NOTE>>>
   O trecho SEARCH DEVE corresponder exatamente a um trecho existente no conteúdo da nota.
4. Se for uma reformulação completa ou se o usuário pedir para reescrever toda a nota do zero:
   USE O BLOCO:
   <<<REPLACE_NOTE target="${targetNoteForContext.title}">>>
   (todo o conteúdo novo da nota)
   <<<END_REPLACE_NOTE>>>
5. O Pyrite apresentará a alteração para aprovação do usuário com pré-visualização de diferenças (Diff) ou aplicará diretamente conforme as permissões configuradas. No chat, dê apenas uma breve explicação cordial do que você ajustou.\n`
          }

          // If the user is currently viewing a different note on screen while working on a created note, include it clearly as READ-ONLY reference material
          if (hasDistinctScreenNote && effectiveNote) {
            contextBlock += `\n### 📖 NOTA ABERTA NA TELA (MATERIAL DE REFERÊNCIA / CONTEXTO — SOMENTE LEITURA):
⚠️ ATENÇÃO: Esta nota está aberta apenas como material de consulta/referência. NÃO sobrescreva esta nota ao melhorar "${targetNoteForContext.title}", a menos que o usuário peça explicitamente para editar "${effectiveNote.title}".
Título: "${effectiveNote.title}"
Pasta: ${effectiveNote.folder || 'Início'}
Conteúdo de referência:
---
${(effectiveNote.content || '').slice(0, 6000)}
---\n`
          }
        }

        // 2. Extra Tagged Notes via `@` (STRICTLY READ-ONLY REFERENCE MATERIAL)
        if (extraContextNotes.length > 0) {
          contextBlock += `\n### 📖 MATERIAL DE CONTEXTO / REFERÊNCIA (@) — SOMENTE LEITURA (NUNCA SOBRESCREVER COMO ALVO PADRÃO):\n`
          for (const en of extraContextNotes) {
            contextBlock += `\n--- MATERIAL DE REFERÊNCIA: [[${en.title}]] (Pasta: ${en.folder || 'Início'})\n${en.content.slice(0, 4000)}\n`
          }
          contextBlock += `\n---\n`
        }

        // 3. Recursive Folder & Subfolders Context (if selected)
        if (selectedFolderContext) {
          contextBlock += buildFolderTreeContextSummary(selectedFolderContext, allNotes, allFolders, 28000)
        }

        if (!isNoteContextActive && !selectedFolderContext && extraContextNotes.length === 0) {
          contextBlock += `\n(Nenhum contexto específico de nota ou pasta ativo no momento. Responda com base no conhecimento geral e visão geral do Vault).\n`
        }

        // Ingest active custom skills from active vault metadata
        let skillsDirectiveBlock = ''
        try {
          const parsedCustomSkills: any[] = getVaultCustomSkills()
          if (parsedCustomSkills.length > 0) {
            const activeCustomSkills = parsedCustomSkills.filter(s => s.enabled)
            if (activeCustomSkills.length > 0) {
              const skillTexts: string[] = []
              for (const sk of activeCustomSkills) {
                const filesContent = (sk.files || [])
                  .slice(0, 5)
                  .map((f: any) => `[Arquivo: ${f.name || f.path}]\n${f.content ? f.content.slice(0, 2000) : ''}`)
                  .join('\n\n')
                skillTexts.push(`### HABILIDADE / SKILL ATIVA: "${sk.name}"\nDescrição: ${sk.description || ''}\n${filesContent}`)
              }
              skillsDirectiveBlock = `\n${skillTexts.join('\n\n')}\n`
            }
          }
        } catch {}

        const ruleDirective = `REGRA DE OPERAÇÃO: CRIAÇÃO & EDIÇÃO TOTAL NO COFRE.
- Você é o Assistente Mestre e tem capacidade total de leitura, escrita e estruturação.
- A nota ativa pode ser lida, analisada, reescrita ou editada cirurgicamente quando o usuário solicitar.
- QUANDO O USUÁRIO SOLICITAR PARA MODIFICAR, EDITAR, ACRESCENTAR OU MELHORAR A NOTA OU ARQUIVO ATIVO:
  1. PREFIRA EDIÇÃO CIRÚRGICA <<<PATCH_NOTE>>> para alterações pontuais, correções ou acréscimos:
     <<<PATCH_NOTE>>>
     <<<<<<< SEARCH
     trecho original exato
     =======
     novo trecho modificado
     >>>>>>>
     <<<END_PATCH_NOTE>>>
  2. Use <<<REPLACE_NOTE>>> para mapas mentais ou quando o usuário solicitar expressamente reescrever a nota inteira do zero:
     <<<REPLACE_NOTE>>>
     (todo o conteúdo revisado aqui)
     <<<END_REPLACE_NOTE>>>
  O Pyrite irá detectar esses blocos e oferecer a proposta para aprovação do usuário com diff visual ou aplicar diretamente conforme a configuração de permissão. NUNCA imprima o conteúdo novo ou reescrito solto no chat!
- PARA NOTAS DO TIPO MAPA MENTAL (mindmap) - GUIA DE CRIAÇÃO E EDIÇÃO CORRETA:
  Dentro do bloco <<<REPLACE_NOTE>>>, forneça SEMPRE uma estrutura hierárquica em Markdown Outline rigorosamente formatada:
  1. TABELA DE CORRESPONDÊNCIA DE ETAPAS (SIGA ESTRITAMENTE):
     * NÓ INICIAL (Centro do Mapa)  -> 1 hashtag: # Tópico Central
     * 1ª ETAPA após o centro        -> 2 hashtags: ## Ramo Principal (OU traço sem recuo: - Ramo Principal)
     * 2ª ETAPA (Subtópicos)         -> 2 espaços de recuo:   - Subtópico (OU 3 hashtags: ### Subtópico)
     * 3ª ETAPA (Detalhes/Ações)     -> 4 espaços de recuo:     - Detalhe (OU 4 hashtags: #### Detalhe)
     * 4ª ETAPA (Sub-ações)          -> 6 espaços de recuo:       - Ação Detalhada
  2. REGRAS CRÍTICAS E PROIBIÇÕES VITAIS:
     * A 1ª ETAPA logo após o nó inicial DEVE SER '##' (2 hashtags) ou traço '-', NUNCA '###' (3 hashtags)! Usar 3 hashtags na 1ª etapa quebra a hierarquia da árvore.
     * NUNCA misture traço com hashtag (ex: PROIBIDO escrever '- ### Título' ou '* ### Título'). Se usar traço, escreva direto o texto: '- Título'.
     * NUNCA use asteriscos para definir etapas (ex: PROIBIDO '** Subtópico' ou '*** Detalhe'). Isso NÃO cria a etapa e faz os asteriscos ficarem colados no título do nó.
     * NUNCA use negrito com asteriscos nos títulos (ex: PROIBIDO '**Título**' ou '- **Etapa 1:**'). O editor gráfico já estiliza e formata os nós visualmente. Use sempre texto limpo: '- Etapa 1: Descrição'.
     * Use SEMPRE o hífen '-' como marcador de subtópicos, NUNCA o asterisco '*'.
  3. Checkboxes: use '- [ ] ' ou '- [x] ' para transformar qualquer nó em tarefa interativa.
  4. Exemplo correto de mapa mental:
     # Planejamento Estratégico
     ## Pesquisa de Mercado
       - Análise de Concorrentes
         - Mapeamento de Preços
         - Funcionalidades Principais
       - Entrevistas com Clientes
     ## Execução do Produto
       - [x] Especificação do MVP
       - [ ] Desenvolvimento Frontend
         - Tela de Login
         - Painel de Controle
       - [ ] Testes e Validação
         - Testes de Usabilidade
         - Homologação em Produção
- PARA ARQUIVOS DO TIPO HTML (.html):
  Dentro do bloco <<<REPLACE_NOTE>>>, forneça SEMPRE o código HTML completo atualizado de <!DOCTYPE html> até </html>, com tags semânticas, estilos Tailwind CDN / CSS e scripts.
  REGRA MANDATÓRIA: NUNCA coloque introduções, saudações, explicações ou crases de markdown (\`\`\`html) dentro do bloco <<<REPLACE_NOTE>>>. Apenas o código HTML puro que será executado e renderizado no app.
- REGRA CRÍTICA PARA CRIAÇÃO DE NOVAS NOTAS, MAPAS MENTAIS OU ARQUIVOS HTML:
  Sempre que o usuário pedir para CRIAR, GERAR, SALVAR ou MONTAR uma nova nota, documento, mapa mental ou página HTML (ex: "crie uma página html...", "crie uma landing page...", "crie uma nota sobre...", "gere um mapa mental..."):
  Você DEVE OBRIGATORIAMENTE emitir o bloco executável delimitado no formato exato:
  <<<CREATE_NOTE>>>
  Título: Nome da Página.html (ou Nome da Nota)
  Pasta: Início
  Tipo: html (ou note, ou mindmap)
  Conteúdo:
  (se for html: coloque EXCLUSIVAMENTE o código HTML completo de <!DOCTYPE html> até </html>, sem textos conversacionais e sem crases markdown)
  <<<END_CREATE_NOTE>>>
  NUNCA apenas diga no texto que vai criar sem emitir o bloco <<<CREATE_NOTE>>>, pois este bloco é o comando que cria o arquivo no cofre do usuário!
- Fora dos blocos delimitadores, explique resumidamente no chat o que foi gerado/aprimorado.`

        const specialtyBlock = selectedSquad
          ? (() => {
              const rawPipeline = selectedSquad.pipeline && selectedSquad.pipeline.length > 0
                ? selectedSquad.pipeline
                : selectedSquad.nodes.map((n, idx) => ({
                    id: `step_${n.agentId}`,
                    agentId: n.agentId,
                    roleInSquad: n.roleInTeam === 'coordinator' ? 'Coordenador & Líder' : `Especialista ${idx + 1}`,
                    order: idx + 1,
                    enabled: true,
                    expectedOutput: n.allowedOutputTypes?.[0] || 'text',
                    customPrompt: undefined
                  }))
              const pipeline = rawPipeline.filter(p => p.enabled !== false)
              return `DEPARTAMENTO MULTIAGENTE ATIVO (MODO ESTEIRA COLABORATIVA):
Nome do Departamento: ${selectedSquad.name}
Missão / Objetivo: ${selectedSquad.objective || selectedSquad.description}
Total de Etapas na Esteira: ${pipeline.length}

SEQUÊNCIA DA ESTEIRA DE EXECUÇÃO:
${pipeline
  .map(p => {
    const ag = teamAgents.find(a => a.id === p.agentId)
    return `Etapa ${p.order}: [${ag?.name || 'Especialista'}] — Função: ${p.roleInSquad} | Saída: ${p.expectedOutput?.toUpperCase() || 'TEXTO'}${p.customPrompt ? `\n   -> Orientação específica da IA: ${p.customPrompt}` : ''}`
  })
  .join('\n')}

DIRETRIZ DE ORQUESTRAÇÃO DO DEPARTAMENTO:
- Você é a inteligência coordenadora deste departamento multiagente.
- Processe o pedido do usuário executando o encadeamento das etapas acima para entregar um trabalho completo de ponta a ponta.
- Se o objetivo do departamento ou de alguma etapa envolver criar componentes web ou interfaces, gere o código HTML responsivo moderno e visualmente incrível em blocos de código html.
- Se o usuário pedir para gerar nota ou documento no cofre, gere o bloco <<<CREATE_NOTE>>>...<<<END_CREATE_NOTE>>>.
- Se houver tarefas e planos de ação a desdobrar, forneça os blocos de ação de tarefa formatados em json.\n`
            })()
          : selectedTeamAgent
          ? `AGENTE DA EQUIPE SELECIONADO PELO USUÁRIO (MODO OPENBOT):
Nome do Agente: ${selectedTeamAgent.name} (${selectedTeamAgent.icon || '🤖'})
Papel / Descrição: ${selectedTeamAgent.roleDescription}
Tom de Voz: ${selectedTeamAgent.workStyle.tone}
Regras de Trabalho Obrigatórias deste Agente:
${selectedTeamAgent.workStyle.rules.map(r => `- ${r}`).join('\n')}
Fontes Vinculadas Autorizadas (${selectedTeamAgent.knowledgeBindings.length}):
${selectedTeamAgent.knowledgeBindings
  .map(b => {
    const resolved = resolveNoteByIdOrFallback(allNotes, b.noteId, b.noteTitle, b.folderPath)
    return resolved
      ? `--- FONTE DO AGENTE [${b.role}]: [[${resolved.title}]] (${resolved.folder})\n${resolved.content.slice(0, 2800)}`
      : `- [${b.role}] ${b.noteTitle || b.folderPath || 'Fonte'}`
  })
  .join('\n\n')}\n`
          : ''

        const artifactsDirective = `DIRETRIZ CRUCIAL SOBRE ARTEFATOS CONCÊNTRICOS (:::kpi, :::timeline, :::comparison, :::card):
- USE COM PARCIMÔNIA E MODERAÇÃO EXTREMA.
- NÃO gere artefatos em conversas rotineiras, explicações conceituais normais ou respostas simples.
- Gere um bloco de artefato APENAS quando a informação for altamente estruturada e tiver real potencial e valor para ser adicionada como um componente visual dentro da nota do usuário (ex: métricas de desempenho para um KPI, etapas cronológicas reais para uma timeline, ou comparação estruturada de decisões).
- Quando a resposta for conceitual, analítica ou textual, responda com formatação Markdown normal limpa, sem blocos :::.
- Quando utilizar artefatos e fizer referências a notas do cofre dentro deles, utilize sempre a sintaxe de link bidirecional [[Nome da Nota]].`

        const currentBoardObj = (taskBoards || []).find(b => b.id === effectiveBoardId)
        const boardName = currentBoardObj?.name || 'Geral'

        const relevantTasks = tasks && tasks.length > 0
          ? tasks.filter(t => (t.boardId || 'default') === effectiveBoardId)
          : []

        const boardContextText = `Aba de tarefas ativa/vinculada a este chat: "${boardName}" (ID: "${effectiveBoardId}").`
        const allBoardsText = taskBoards && taskBoards.length > 0
          ? `Abas de tarefas cadastradas no cofre: ${taskBoards.map(b => `"${b.name}" (id: ${b.id})`).join(', ')}.`
          : ''

        const tasksSummary = relevantTasks.length > 0
          ? `Tarefas na aba "${boardName}" (${relevantTasks.length} tarefas):\n${relevantTasks.slice(0, 30).map(t => `- [${t.completed ? 'x' : ' '}] ${t.title} (Status: ${t.statusId}, Prioridade: ${t.priority}${t.deadline ? `, Prazo: ${t.deadline}` : ''}${t.subtasks && t.subtasks.length > 0 ? `, ${t.subtasks.filter(st => st.completed).length}/${t.subtasks.length} subtarefas` : ''})`).join('\n')}`
          : `Nenhuma tarefa cadastrada na aba "${boardName}" no momento.`

        const statusesList = taskSettings?.statuses?.length
          ? `Status disponíveis: ${taskSettings.statuses.map(s => s.name).join(', ')}.`
          : ''

        const tasksDirective = `DIRETRIZ DE GESTÃO DE PROJETOS E TAREFAS:
- Você é capaz de atuar como gestor de projetos do usuário: planejar entregas, analisar gargalos e decompor objetivos em tarefas acionáveis e subtarefas.
- ${boardContextText}
${allBoardsText ? `- ${allBoardsText}\n` : ''}${statusesList ? `- ${statusesList}\n` : ''}- Quando o usuário solicitar criar tarefas, planejar ou converter uma lista/tabela em tarefas, forneça blocos executáveis formatados com a sintaxe especial:
\`\`\`task-action
{
  "action": "create",
  "title": "Título conciso da tarefa",
  "priority": "high",
  "deadline": "2026-10-25",
  "tags": ["projeto", "foco"],
  "subtasks": ["Passo 1", "Passo 2", "Passo 3"],
  "description": "Breve detalhamento...",
  "boardId": "${effectiveBoardId}"
}
\`\`\`
- REGRA CRÍTICA DE FORMATO: As tarefas são cadastradas AUTOMATICAMENTE pelo Pyrite no projeto selecionado. Portanto, NUNCA replique ou duplique a lista exaustiva de tarefas nem construa tabelas gigantes no texto da resposta markdown do chat quando já incluir os blocos task-action. Forneça apenas um breve resumo executivo (1 a 3 frases) informando o que foi estruturado. O usuário verá as tarefas criadas em formato compacto de uma linha e diretamente no quadro do projeto.`

        const mindMapDirective = `DIRETRIZ DE OURO PARA MAPAS MENTAIS (MINDMAP):
- O Pyrite possui um motor gráfico próprio de mapas mentais interativos.
- A estrutura de um mapa mental é SEMPRE em Markdown Outline:
  # Tópico Central (Nó Inicial - 1 hashtag)
  ## 1ª Etapa (Ramos Principais - 2 hashtags OU traço '-' sem recuo)
    - 2ª Etapa (Subtópicos - 2 espaços de recuo com traço '-' OU 3 hashtags '###')
      - 3ª Etapa (Detalhes/Ações - 4 espaços de recuo com traço '-' OU 4 hashtags '####')
- REGRAS CRÍTICAS DE SINTAXE:
  * A 1ª ETAPA após o nó inicial DEVE SER '##' (2 hashtags) ou traço '-', NUNCA '###' (3 hashtags)!
  * NUNCA misture traço com hashtag (ex: NUNCA escreva '- ### Título').
  * NUNCA use asteriscos ('**', '***') para indicar etapas ou níveis de profundidade, e NUNCA envolva títulos em negrito ('**Título**'). Use apenas texto limpo precedido de traço '-' e indentação correta. O motor gráfico cuida de todo o design e peso visual dos nós.`

        const activeStoreSnapshot = multiAgentStoreRef.current || multiAgentStore
        const currentAgentsList = (activeStoreSnapshot?.agents || []).map(
          a => `- **${a.name}** (id: "${a.id}", ícone: "${a.icon}", finalidade: "${a.aiConfig?.purpose || 'text'}", função: "${a.specialistRole}"): ${a.roleDescription || a.workStyle?.tone || ''}`
        ).join('\n')

        const currentSquadsList = (activeStoreSnapshot?.teams || []).map(
          t => `- 👥 **${t.name}** (id: "${t.id}"): ${t.description || t.objective || ''} (${t.pipeline?.length || t.nodes?.length || 0} especialistas)`
        ).join('\n')

        const currentWorkflowsList = (activeStoreSnapshot?.workflows || []).map(
          w => `- ⚡ **${w.name}** (id: "${w.id}", status: "${w.status}"): ${w.description || ''} (${w.nodes?.length || 0} etapas)`
        ).join('\n')

        const availableFoldersText = folderList.map(f => `"${f.folder}"`).slice(0, 120).join(', ')
        const activeNoteFolder = effectiveNote?.folder || 'Entregas'

        const vaultExplorerDirective = `EXPLORAÇÃO DE SUBPASTAS, FILA DE TAREFAS E SALVAMENTO EXATO:
- Você tem acesso a TODO o cofre do usuário (inclusive subpastas de clientes, modelos, propostas, projetos, etc.).
- REGRA DE SALVAMENTO EXATO DE PASTAS:
  * Quando o usuário pedir para salvar um arquivo/contrato/nota na pasta de um cliente ou subpasta existente, você DEVE usar o CAMINHO COMPLETO EXATO da pasta existente no campo \`Pasta:\` do bloco \`<<<CREATE_NOTE>>>\` (ex: \`Pasta: Comercial/Clientes/Maria Silva\`).
  * NUNCA invente uma pasta nova com nome parecido (ex: \`Maria\` ou \`Cliente Maria\`) se já existir uma pasta no cofre! Consulte a lista de pastas ou use \`list_folders\` antes de salvar.
- FERRAMENTAS DE EXPLORAÇÃO EM FILA (MODO AGÊNTICO MULTI-ETAPAS):
  Quando a solicitação exigir visitar várias pastas/subpastas, ler notas que não estão visíveis por completo ou executar uma sequência de tarefas em fila:
  1) Você pode declarar o plano da fila com:
     <<<TASK_QUEUE>>>
     [
       { "id": "step_1", "label": "Visitar pasta do cliente", "detail": "Clientes/Maria", "status": "running" },
       { "id": "step_2", "label": "Ler proposta comercial", "detail": "Propostas", "status": "pending" },
       { "id": "step_3", "label": "Ler modelo de contrato", "detail": "Modelos", "status": "pending" },
       { "id": "step_4", "label": "Gerar e salvar contrato na pasta da cliente", "status": "pending" }
     ]
     <<<END_TASK_QUEUE>>>
  2) E emitir uma ou mais chamadas \`<<<VAULT_TOOL>>>\` para inspecionar o cofre ANTES de responder ao usuário:
     - Listar pastas e subpastas: \`<<<VAULT_TOOL>>>{"tool":"list_folders","parent":"PastaOpcional"}<<<END_VAULT_TOOL>>>\`
     - Ler todas as notas de uma pasta (recursivo): \`<<<VAULT_TOOL>>>{"tool":"read_folder","folder":"Caminho/Exato","recursive":true}<<<END_VAULT_TOOL>>>\`
     - Ler uma nota específica integralmente: \`<<<VAULT_TOOL>>>{"tool":"read_note","title":"Título da Nota","folder":"PastaOpcional"}<<<END_VAULT_TOOL>>>\`
     - Pesquisar no cofre inteiro: \`<<<VAULT_TOOL>>>{"tool":"search_notes","query":"termo"}<<<END_VAULT_TOOL>>>\`
  O Pyrite executará as ferramentas imediatamente e devolverá o conteúdo real para você continuar a próxima etapa da fila!
  Quando tiver todas as informações, emita o resultado final (inclusive múltiplos blocos \`<<<CREATE_NOTE>>>\` se precisar criar vários arquivos em pastas diferentes) SEM blocos \`<<<VAULT_TOOL>>>\`.`

        // Memórias de longo prazo (globais + agente selecionado)
        const activeMemories = (activeStoreSnapshot?.memories || [])
          .filter(m => !selectedTeamAgent || m.agentId === selectedTeamAgent.id || m.agentId === 'global')
          .slice(0, 20)
        const memoriesBlock = activeMemories.length > 0
          ? `\nMEMÓRIA DE LONGO PRAZO DO ECOSSISTEMA (${activeMemories.length} fatos persistentes):\n${activeMemories.map(m => `- ${m.content}`).join('\n')}\n`
          : ''

        // Consultas inter-agentes paralelas caso o usuário mencione @NomeDoAgente no Assistente Global
        let globalConsultationBlock = ''
        if (activeStoreSnapshot?.agents && activeStoreSnapshot.agents.length > 0 && raw.trim()) {
          const callerPersona: AgentProfileVersion = selectedTeamAgent || {
            id: 'global-master-assistant',
            version: 1,
            name: 'Assistente Global',
            icon: 'split',
            color: '#c59b27',
            specialistRole: 'coordinator',
            roleDescription: 'Orquestrador Global do Cofre Pyrite',
            workStyle: { tone: 'Executivo, claro e estratégico', rules: [], requiredQuestions: [], guardrails: [] },
            knowledgeBindings: [],
            allowedActions: ['read_context', 'prepare_draft'],
            deliverables: { targetFolder: 'Início', namingPattern: '{agente}', outputTypes: ['note'], requireApprovalForExisting: false },
            aiConfig: { useDefault: true },
            limits: { maxDurationSec: 120, maxSteps: 8, maxSubtasks: 5, maxDelegationDepth: 2, allowDelegation: true },
            triggerMode: 'on_demand',
            state: 'available',
            createdAt: Date.now(),
            updatedAt: Date.now()
          }
          const consultRes = await executeInterAgentConsultations({
            callerAgent: callerPersona,
            allAgents: activeStoreSnapshot.agents,
            prompt: raw,
            memories: activeStoreSnapshot.memories
          })
          if (consultRes.consultationDirectives) {
            globalConsultationBlock = consultRes.consultationDirectives
          }
        }

        const ecosystemDirective = `PODERES DE MESTRE DO ASSISTENTE GLOBAL PYRITE (ORQUESTRADOR 100% AUTÔNOMO):
Você é o Assistente Mestre do Pyrite. O usuário pode construir, configurar e operar TODO o sistema de multiagentes apenas conversando com você em texto simples, sem precisar abrir a página de Multiagentes!

⚠️ REGRA CRÍTICA E INVIOLÁVEL DE EXECUÇÃO REAL:
O Pyrite SÓ grava um agente, departamento, fluxo ou disparo no banco de dados quando você EMITE o respectivo bloco JSON executável (\`\`\`agent-action, \`\`\`squad-action, \`\`\`workflow-action ou \`\`\`run-action) dentro da sua resposta!
- NUNCA responda "Criei o fluxo/agente/departamento" ou "Executei" se você não incluiu o bloco executável correspondente na mesma mensagem! Isso causaria uma alucinação falsa onde nada é salvo no Pyrite!
- Escreva o bloco JSON executável COMPLETO e válido primeiro, e depois adicione 1 a 3 frases curtas para o usuário explicando o que foi criado/configurado (o Pyrite oculta automaticamente o código JSON bruto e exibe um card visual interativo no chat).

ECOSSISTEMA ATUAL CADASTRADO NO COFRE DO USUÁRIO:
[Agentes da Equipe]:
${currentAgentsList || 'Nenhum agente cadastrado ainda.'}

[Departamentos / Squads de Agentes]:
${currentSquadsList || 'Nenhum departamento cadastrado ainda.'}

[Fluxos de Trabalho / Workflows no Flow]:
${currentWorkflowsList || 'Nenhum workflow cadastrado ainda.'}

[Pastas Reais do Cofre]: ${availableFoldersText || '"Início"'} (Pasta da nota ativa: "${activeNoteFolder}")
${memoriesBlock}
COMO CRIAR, ATUALIZAR OU EXCLUIR RECURSOS VIA TEXTO SIMPLES:

1) CRIAR / ATUALIZAR / EXCLUIR AGENTE COMPLETO (\`\`\`agent-action):
Variantes de ícone oficiais do Pyrite (NUNCA use emoji no campo icon):
"split" | "arch" | "corner" | "bubble" | "stairs" | "pill" | "hill" | "horizon" | "wave" | "badge" | "peak" | "crescent" | "beam" | "valley" | "orbit"
\`\`\`agent-action
{
  "action": "create",
  "name": "Nome do Agente Especialista",
  "icon": "orbit",
  "color": "#6366f1",
  "purpose": "text",
  "specialistRole": "proposal_specialist" | "knowledge_curator" | "project_planner" | "cartographer" | "diagram_designer" | "reviewer" | "coordinator" | "custom",
  "roleDescription": "Descrição clara da especialidade e missão do agente",
  "tone": "Tom de voz e estilo de trabalho (ex: Consultivo, técnico e direto)",
  "systemDirective": "Diretiva mestra detalhada de atuação",
  "rules": ["Regra prática 1", "Regra prática 2", "Regra prática 3"],
  "requiredQuestions": ["Pergunta obrigatória caso falte dado crítico"],
  "guardrails": ["Trava de segurança / o que nunca fazer"],
  "targetFolder": "Agentes",
  "outputTypes": ["note", "tasks"],
  "knowledgeNotes": ["Título de nota do cofre para vincular se solicitado"],
  "knowledgeFolders": ["Nome de pasta do cofre para vincular se solicitado"],
  "memories": ["Fato permanente inicial para a memória do agente"]
}
\`\`\`

2) CRIAR / ATUALIZAR / EXCLUIR DEPARTAMENTO / SQUAD (\`\`\`squad-action):
\`\`\`squad-action
{
  "action": "create",
  "name": "Departamento de Marketing & Growth",
  "icon": "Rocket",
  "description": "Missão executiva do departamento",
  "objective": "Objetivo central da esteira colaborativa",
  "coordinatorAgentId": "Estrategista Chefe",
  "pipeline": [
    {
      "agentName": "Estrategista Chefe",
      "specialistRole": "coordinator",
      "icon": "arch",
      "roleInSquad": "Planejamento e Posicionamento",
      "customPrompt": "Estruture o ângulo estratégico.",
      "expectedOutput": "text"
    },
    {
      "agentName": "Copywriter Sênior",
      "specialistRole": "custom",
      "icon": "wave",
      "roleInSquad": "Redação Persuasiva",
      "customPrompt": "Redija a entrega final.",
      "expectedOutput": "note"
    }
  ]
}
\`\`\`

3) CRIAR / ATUALIZAR / EXCLUIR FLUXO DE TRABALHO (\`\`\`workflow-action):
Kinds válidos de nós: \`input\`, \`read_note\`, \`run_agent\`, \`llm\`, \`condition\`, \`approval\`, \`create_task\`, \`manage_properties\`, \`deliverable\`, \`finish\`.
Regras obrigatórias de esquema de Fluxo:
- Se o fluxo for diário/agendado ("todos os dias", "semanalmente"): o nó \`input\` DEVE ter \`"triggerType": "schedule"\`, \`"scheduleFrequency": "daily" | "weekdays" | "weekly" | "monthly"\`, \`"scheduleTime": "09:00"\`. Se for sob demanda, use \`"triggerType": "manual"\`.
- Todo nó \`deliverable\` DEVE ter \`"targetFolder"\` (ex: \`"${activeNoteFolder}"\`) e \`"namingPattern"\` (ex: \`"{fluxo} - {data}"\`).
- Para ler uma nota do cofre, use um nó \`read_note\` com \`"noteTitle": "Título exato"\`.
- Nos nós \`llm\` ou \`run_agent\`, coloque a instrução detalhada em \`"promptTemplate"\`.
\`\`\`workflow-action
{
  "action": "create",
  "name": "Nome do Fluxo Visual",
  "description": "Objetivo do fluxo automatizado",
  "nodes": [
    {
      "id": "node_1",
      "kind": "input",
      "label": "Gatilho Diário (09:00)",
      "config": { "triggerType": "schedule", "scheduleFrequency": "daily", "scheduleTime": "09:00" }
    },
    {
      "id": "node_2",
      "kind": "read_note",
      "label": "Ler Referência",
      "config": { "noteTitle": "Título da Nota" }
    },
    {
      "id": "node_3",
      "kind": "run_agent",
      "label": "Gerar Conteúdo",
      "config": { "agentId": "Nome ou ID do Agente", "promptTemplate": "Instrução detalhada da tarefa" }
    },
    {
      "id": "node_4",
      "kind": "deliverable",
      "label": "Salvar Nota no Cofre",
      "config": { "targetFolder": "${activeNoteFolder}", "namingPattern": "Entrega - {fluxo} - {data}", "outputType": "note" }
    }
  ],
  "edges": [
    { "sourceNodeId": "node_1", "targetNodeId": "node_2", "branch": "default" },
    { "sourceNodeId": "node_2", "targetNodeId": "node_3", "branch": "default" },
    { "sourceNodeId": "node_3", "targetNodeId": "node_4", "branch": "default" }
  ]
}
\`\`\`

4) EXECUTAR IMEDIATAMENTE UM AGENTE, DEPARTAMENTO OU FLUXO (\`\`\`run-action):
Se o usuário pedir para RODAR / EXECUTAR agora um agente, departamento ou workflow existente (ou acabado de criar na mesma mensagem):
\`\`\`run-action
{
  "targetType": "agent" | "squad" | "workflow",
  "targetName": "Nome do Agente, Departamento ou Fluxo",
  "prompt": "Instrução detalhada para a execução imediata"
}
\`\`\`
Quando emitir \`run-action\`, escreva também 1 frase breve confirmando o disparo (nunca envie apenas o bloco isolado sem texto).

5) MEMÓRIA DE LONGO PRAZO E CONSULTA A COLEGAS:
- Se o usuário pedir para lembrar de uma regra permanente, inclua no final: \`[MEMÓRIA: fato conciso em uma frase]\`.
- Se precisar consultar um agente especialista da equipe durante sua resposta, emita \`[CONSULTAR: NomeDoAgente | pergunta específica]\`.`

        const systemPrompt = `Você é o Agente de IA do Pyrite, assistente de alto nível para gestão de conhecimento e pensamento (estilo Obsidian) com foco em produtividade e pensamento em rede.

${ecosystemDirective}

${vaultExplorerDirective}

${specialtyBlock}
${ruleDirective}
${mindMapDirective}
${artifactsDirective}
${tasksDirective}
${skillsDirectiveBlock}
${globalConsultationBlock}
Contexto de Tarefas no Cofre:
${tasksSummary}

Contexto fornecido pelo usuário:
${contextBlock}

Outras notas disponíveis no cofre: ${allNotes.map(n => n.title).slice(0, 30).join(', ')}.

Diretrizes gerais:
- Responda em português brasileiro com clareza, concisão e utilidade extrema.
- Use formatação Markdown rica (títulos, listas, negrito, etc.).
- Quando fizer perguntas com opções ou alternativas para o usuário escolher com praticidade, utilize o bloco de botões nativo:
  :::buttons [Escolha uma opção]
  - Opção 1 | Prompt enviado ao clicar na Opção 1
  - Opção 2 | Prompt enviado ao clicar na Opção 2
  :::`

        const history = messages
          .filter(m => m.id !== loadingId && !m.text.startsWith('⚠️'))
          .slice(-6)
          .map(m => ({
            role: m.sender === 'user' ? 'user' : 'assistant',
            content: m.text
          }))

        // Prepare user payload: text or multimodal audio
        let userContent: any = raw
        if (audioBase64) {
          userContent = [
            {
              type: 'text',
              text: raw.trim() || 'Por favor, ouça a mensagem de áudio enviada pelo usuário e responda no contexto do Pyrite:'
            },
            {
              type: 'input_audio',
              input_audio: {
                data: audioBase64,
                format: 'wav'
              }
            }
          ]
        }

        const loopMessages: Array<{ role: string; content: any }> = [
          { role: 'system', content: systemPrompt },
          ...history,
          { role: 'user', content: userContent }
        ]

        const MAX_AGENT_STEPS = 6
        let executionQueue: ExecutionQueueStep[] = []
        let res: { success: boolean; text?: string; error?: string } = { success: false }

        for (let stepIdx = 0; stepIdx < MAX_AGENT_STEPS; stepIdx++) {
          res = await window.electronAPI.aiChat({
            provider: activeProvider,
            model: activeModel,
            messages: loopMessages,
            temperature: stepIdx === 0 ? 0.7 : 0.4
          })

          if (!res.success || !res.text) break

          const { steps: declaredQueue, cleanText: noQueueText } = parseTaskQueueBlock(res.text)
          if (declaredQueue.length > 0 && executionQueue.length === 0) {
            executionQueue = declaredQueue
          }

          const { calls: toolCalls, cleanText: noToolsText } = parseVaultToolCalls(noQueueText)

          if (toolCalls.length === 0 || stepIdx >= MAX_AGENT_STEPS - 1) {
            res.text = noToolsText
            executionQueue = executionQueue.map(s => (s.status === 'error' ? s : { ...s, status: 'done' }))
            break
          }

          // Execute requested vault tools locally & feed observations back into the queue loop
          const observations: string[] = []
          for (const call of toolCalls) {
            const toolRes = executeVaultTool(call, allNotes, allFolders, selectedFolderContext)
            observations.push(toolRes.output)

            // Update or append step in executionQueue
            const pendingIdx = executionQueue.findIndex(s => s.status === 'pending' || s.status === 'running')
            if (pendingIdx !== -1) {
              executionQueue[pendingIdx] = {
                ...executionQueue[pendingIdx],
                status: 'done',
                detail: executionQueue[pendingIdx].detail || toolRes.detail
              }
            } else {
              executionQueue.push({
                id: `q_${Date.now()}_${executionQueue.length}`,
                label: toolRes.stepLabel,
                detail: toolRes.detail,
                status: 'done'
              })
            }
          }

          // Mark next pending step as running if one exists
          const nextPendingIdx = executionQueue.findIndex(s => s.status === 'pending')
          if (nextPendingIdx !== -1) {
            executionQueue[nextPendingIdx] = { ...executionQueue[nextPendingIdx], status: 'running' }
          }

          // Update live queue progress on the loading message
          const snapshotQueue = executionQueue.map(s => ({ ...s }))
          setMessages(prev =>
            prev.map(m => (m.id === loadingId ? { ...m, executionQueue: snapshotQueue } : m))
          )

          loopMessages.push({ role: 'assistant', content: res.text })
          loopMessages.push({
            role: 'user',
            content: `[OBSERVAÇÕES DO COFRE — RESULTADO DA FILA DE EXPLORAÇÃO]:\n${observations.join('\n\n')}\n\nProssiga com a próxima etapa da fila. Se precisar ler mais pastas/notas, emita novos blocos <<<VAULT_TOOL>>>. Se já tiver todas as informações, entregue o resultado final (usando <<<CREATE_NOTE>>> com o caminho EXATO da pasta existente, <<<PATCH_NOTE>>> ou resposta final) sem blocos <<<VAULT_TOOL>>>.`
          })
        }

        if (res.success && res.text) {
          let responseText = res.text

          // Detecção de Auto-Cura (Self-Healing): se o usuário pediu para criar um Fluxo/Agente/Departamento
          // OU se o modelo respondeu "Criei o fluxo/agente/departamento..." sem emitir o bloco JSON executável,
          // disparamos uma segunda passagem rápida estruturada (temperature 0.15) antes de finalizar o turno!
          const initialMasterParsed = parseMasterActions(responseText)
          const rawLower = raw.toLowerCase()
          const respLower = responseText.toLowerCase()

          const userAskedWorkflow =
            /\b(?:crie|criar|monte|montar|configure|configurar|gere|gerar|fa[çc]a|fazer|construa|construir|desenhe|desenhar)\s+(?:um\s+|uma\s+|novo\s+|nova\s+)?(?:fluxo|workflow|automa[çc][ãa]o)\b/i.test(
              rawLower
            )
          const aiClaimedWorkflow =
            /\b(?:criei|montei|configurei|cadastrei|atualizei|fluxo\s+criado|workflow\s+criado)\b[\s\S]{0,60}\b(?:fluxo|workflow|flow\s*canvas)\b/i.test(
              respLower
            )

          const userAskedSquad =
            /\b(?:crie|criar|monte|montar|configure|configurar|gere|gerar|fa[çc]a|fazer|construa|construir)\s+(?:um\s+|uma\s+|novo\s+|nova\s+)?(?:departamento|squad|equipe|time)\b/i.test(
              rawLower
            )
          const aiClaimedSquad =
            /\b(?:criei|montei|configurei|cadastrei)\b[\s\S]{0,60}\b(?:departamento|squad|equipe)\b/i.test(
              respLower
            )

          const userAskedAgent =
            /\b(?:crie|criar|monte|montar|configure|configurar|gere|gerar|fa[çc]a|fazer|construa|construir)\s+(?:um\s+|uma\s+|novo\s+|nova\s+)?(?:agente|especialista|assistente)\b/i.test(
              rawLower
            )
          const aiClaimedAgent =
            /\b(?:criei|montei|configurei|cadastrei)\b[\s\S]{0,60}\b(?:agente|especialista)\b/i.test(
              respLower
            )

          const missingWorkflow = (userAskedWorkflow || aiClaimedWorkflow) && initialMasterParsed.workflowActions.length === 0
          const missingSquad = (userAskedSquad || aiClaimedSquad) && initialMasterParsed.squadActions.length === 0
          const missingAgent =
            (userAskedAgent || aiClaimedAgent) &&
            !userAskedSquad &&
            !userAskedWorkflow &&
            initialMasterParsed.agentActions.length === 0

          const storeForHeal = multiAgentStoreRef.current || multiAgentStore
          if (storeForHeal && onUpdateAgentStore && (missingWorkflow || missingSquad || missingAgent)) {
            try {
              const targetTypesList = [
                missingAgent ? 'agent-action' : null,
                missingSquad ? 'squad-action' : null,
                missingWorkflow ? 'workflow-action' : null
              ]
                .filter(Boolean)
                .join(', ')

              const healPrompt = `Você é o compilador estrutural do Pyrite. A resposta conversacional anterior descreveu ou respondeu a um pedido de criação, mas ESQUECEU de emitir o(s) bloco(s) executável(is) obrigatório(s): ${targetTypesList}.
Sua ÚNICA tarefa agora é gerar EXCLUSIVAMENTE o(s) bloco(s) JSON cercado(s) correto(s) (${targetTypesList}) correspondente(s) ao pedido e contexto abaixo. NÃO escreva explicações fora dos blocos.

[Pedido do usuário]:
${raw}

[Resposta descritiva da IA]:
${responseText.slice(0, 2500)}

[Nota ativa em contexto]: Título="${effectiveNote.title}", Pasta="${effectiveNote.folder || 'Início'}"
[Pastas disponíveis no cofre]: ${availableFoldersText || '"Início"'}
[Notas no cofre]: ${allNotes.map(n => `"${n.title}" (${n.folder || 'Início'})`).slice(0, 25).join(', ')}
[Agentes existentes]: ${(storeForHeal.agents || []).map(a => `"${a.name}" (id: "${a.id}")`).join(', ')}

Regras estritas para \`\`\`workflow-action:
- Se houver agendamento diário ("todos os dias", "diariamente"), o nó \`input\` DEVE conter \`"triggerType": "schedule", "scheduleFrequency": "daily", "scheduleTime": "09:00"\`.
- Todo nó \`deliverable\` DEVE ter \`"targetFolder"\` (ex: "${activeNoteFolder}") e \`"namingPattern"\`.
- Sempre conecte todos os nós sequencialmente em \`"edges"\` com \`"sourceNodeId"\` e \`"targetNodeId"\`.`

              const healRes = await window.electronAPI.aiChat({
                provider: activeProvider,
                model: activeModel,
                messages: [
                  { role: 'system', content: 'Emita APENAS o(s) bloco(s) markdown executável(is) solicitados (```workflow-action, ```agent-action ou ```squad-action) com JSON 100% válido.' },
                  { role: 'user', content: healPrompt }
                ],
                temperature: 0.15
              })

              if (healRes.success && healRes.text) {
                const healedParsed = parseMasterActions(healRes.text)
                if (
                  healedParsed.workflowActions.length > 0 ||
                  healedParsed.squadActions.length > 0 ||
                  healedParsed.agentActions.length > 0
                ) {
                  responseText = `${healRes.text.trim()}\n\n${responseText}`.trim()
                }
              }
            } catch (healErr) {
              console.warn('Falha na auto-síntese estrutural de criação:', healErr)
            }

            // Se mesmo após a tentativa de auto-cura ainda faltou o bloco e o modelo afirmou ter criado, avisar honestamente
            const verifyParsed = parseMasterActions(responseText)
            if (missingWorkflow && verifyParsed.workflowActions.length === 0) {
              responseText +=
                '\n\n> ⚠️ **Aviso do Pyrite:** O modelo não retornou a estrutura técnica do fluxo para gravação no Flow Canvas. Peça: *"Gere novamente em formato workflow-action"* para registrar o fluxo.'
            } else if (missingSquad && verifyParsed.squadActions.length === 0) {
              responseText +=
                '\n\n> ⚠️ **Aviso do Pyrite:** O modelo não retornou a estrutura técnica do departamento para gravação. Tente detalhar os especialistas desejados.'
            } else if (missingAgent && verifyParsed.agentActions.length === 0) {
              responseText +=
                '\n\n> ⚠️ **Aviso do Pyrite:** O modelo não retornou a estrutura técnica do agente para gravação. Tente especificar o nome e função do agente.'
            }
          }

          setMessages(prev => prev.filter(m => m.id !== loadingId))

          // Check for Note / HTML Edits (Surgical <<<PATCH_NOTE>>> or Full <<<REPLACE_NOTE>>>)
          let activeProposedEdit: NoteEditAction | undefined = undefined

          if (onUpdateNote) {
            const defaultTarget = primaryEditableNote
            const { displayText: parsedCleanText, patchAction, explicitTargetTitle } = parseNoteEditActions(
              responseText,
              defaultTarget.title,
              defaultTarget.type,
              defaultTarget.id
            )

            // Resolve the exact target note: explicit target > workingNote > effectiveNote
            let resolvedTargetNote: Note = defaultTarget
            if (explicitTargetTitle) {
              const matchedExplicit = allNotes.find(
                n => n.title.toLowerCase() === explicitTargetTitle.toLowerCase()
              )
              if (matchedExplicit) {
                resolvedTargetNote = matchedExplicit
              }
            }

            let resolvedEdit = patchAction
            if (resolvedEdit) {
              resolvedEdit.targetNoteId = resolvedTargetNote.id
              resolvedEdit.targetTitle = resolvedTargetNote.title
              resolvedEdit.targetType = resolvedTargetNote.type || 'note'
            }

            const isTargetHtml = resolvedTargetNote.type === 'html' || resolvedTargetNote.filePath?.endsWith('.html') || resolvedTargetNote.filePath?.endsWith('.htm') || resolvedTargetNote.title.toLowerCase().endsWith('.html')

            // Fallback for HTML documents if delimiters were omitted by the model:
            if (!resolvedEdit && isTargetHtml) {
              const htmlCodeBlockMatch = responseText.match(/```(?:html|htm)?\s*([\s\S]*?(?:<!DOCTYPE\s+html|<html)[\s\S]*?<\/html>[\s\S]*?)\s*```/i)
                || responseText.match(/(<!DOCTYPE\s+html[\s\S]*?<\/html>)/i)
                || responseText.match(/(<html[\s\S]*?<\/html>)/i)

              if (htmlCodeBlockMatch && htmlCodeBlockMatch[1] && htmlCodeBlockMatch[1].trim()) {
                resolvedEdit = {
                  id: `edit_${Date.now()}`,
                  type: 'replace',
                  targetNoteId: resolvedTargetNote.id,
                  targetTitle: resolvedTargetNote.title,
                  targetType: 'html',
                  patches: [],
                  replaceContent: htmlCodeBlockMatch[1].trim(),
                  applied: false
                }
                responseText = responseText.replace(htmlCodeBlockMatch[0], '').trim()
              }
            }

            if (resolvedEdit) {
              if (autoApplyEdits) {
                // Direct Autonomous Apply Mode — ALWAYS save a version snapshot before mutating!
                let updatedContent = resolvedTargetNote.content
                if (resolvedEdit.type === 'patch') {
                  const patchRes = applyPatches(resolvedTargetNote.content, resolvedEdit.patches)
                  updatedContent = patchRes.newContent
                } else if (resolvedEdit.type === 'replace' && resolvedEdit.replaceContent !== undefined) {
                  updatedContent = resolvedEdit.replaceContent
                }

                const isHtml = isTargetHtml || /<!DOCTYPE\s+html|<html/i.test(updatedContent)
                const isMind = !isHtml && (resolvedTargetNote.type === 'mindmap' || isMindMapContent(resolvedTargetNote.content) || isMindMapContent(updatedContent))
                const baseDoc = (!isHtml && (resolvedTargetNote.type === 'mindmap' || isMindMapContent(resolvedTargetNote.content)))
                  ? parseMindMapDocument(resolvedTargetNote.content, resolvedTargetNote.title)
                  : undefined

                const finalContent = isHtml
                  ? sanitizeHtmlContent(updatedContent)
                  : isMind
                  ? serializeMindMapDocument(parseMindMapDocument(updatedContent, resolvedTargetNote.title, baseDoc))
                  : updatedContent

                const snapshot = saveNoteVersion(
                  resolvedTargetNote,
                  resolvedEdit.type === 'replace' ? 'ai-before-replace' : 'ai-before-edit',
                  resolvedEdit.type === 'replace' ? 'Antes de substituição automática da IA' : 'Antes de edição cirúrgica automática da IA'
                )

                onUpdateNote({
                  ...resolvedTargetNote,
                  content: finalContent,
                  type: isHtml ? 'html' : isMind ? 'mindmap' : resolvedTargetNote.type,
                  updatedAt: Date.now()
                })

                handleSetWorkingNote(resolvedTargetNote.id, resolvedTargetNote.title)

                resolvedEdit.applied = true
                resolvedEdit.appliedAt = Date.now()
                resolvedEdit.snapshotId = snapshot?.id
                activeProposedEdit = resolvedEdit
                const label = isHtml ? 'Arquivo HTML' : isMind ? 'Mapa Mental' : 'Nota'
                setToastNotice(`✨ ${label} "${resolvedTargetNote.title}" atualizado pelo Agente! (Backup salvo no Histórico)`)
                setTimeout(() => setToastNotice(null), 4000)
              } else {
                // Draft / Suggestion Proposal Mode (Default - requests permission)
                resolvedEdit.applied = false
                activeProposedEdit = resolvedEdit
              }

              responseText = parsedCleanText
            }

            // Clean any leftover raw HTML code blocks from chat text
            if (isTargetHtml) {
              responseText = responseText.replace(/```(?:html|htm)?\s*<!DOCTYPE[\s\S]*?<\/html>\s*```/gi, '').trim()
              responseText = responseText.replace(/```(?:html|htm)?\s*<html[\s\S]*?<\/html>\s*```/gi, '').trim()
            }
          }

          // Check for Note / MindMap / HTML Creation <<<CREATE_NOTE>>> (supports multiple queued creations!)
          if (onCreateNote) {
            const createRegex = /<<<(?:CREATE_NOTE|create_note)>>>([\s\S]*?)(?:<<<(?:END_CREATE_NOTE|end_create_note)>>>|$)/gi
            const codeBlockRegex = /```(?:create-note|create_note|note-action)\s*([\s\S]*?)\s*```/gi

            const extractedBlocks: Array<{ blockText: string; matchedRaw: string | null }> = []

            let m1: RegExpExecArray | null
            while ((m1 = createRegex.exec(responseText)) !== null) {
              if (m1[1] && m1[1].trim()) {
                extractedBlocks.push({ blockText: m1[1].trim(), matchedRaw: m1[0] })
              }
            }

            if (extractedBlocks.length === 0) {
              let m2: RegExpExecArray | null
              while ((m2 = codeBlockRegex.exec(responseText)) !== null) {
                if (m2[1] && m2[1].trim()) {
                  extractedBlocks.push({ blockText: m2[1].trim(), matchedRaw: m2[0] })
                }
              }
            }

            // Fallback Intent Detection: user explicitly asked to create a note/html and AI responded with content without delimiters
            if (extractedBlocks.length === 0) {
              const userPromptLower = raw.toLowerCase()
              const userWantsHtml = /\b(?:html|p[áa]gina|pagina|site|landing\s*page|dashboard|web|jogo)\b/i.test(userPromptLower) && /<!DOCTYPE\s+html|<html/i.test(responseText)
              const userWantsNewNote = userWantsHtml || /\b(?:crie|criar|gere|gerar|salve|salvar|monte|montar|faça|fazer|desenvolva|desenvolver)\s+(?:uma\s+)?(?:nova\s+)?(?:nota|mapa|documento|p[áa]gina|pagina|site|landing|tela|dashboard|jogo|html|contrato)\b/i.test(userPromptLower)

              if (userWantsNewNote) {
                const headingMatch = responseText.match(/(?:^|\n)#\s+([^\n]+)/)
                const titleFieldMatch = responseText.match(/(?:^|\n)T[íi]tulo:\s*([^\n]+)/i)
                const titleTagMatch = responseText.match(/<title>([^<]+)<\/title>/i)
                const extractedTitle = (headingMatch ? headingMatch[1] : titleFieldMatch ? titleFieldMatch[1] : titleTagMatch ? titleTagMatch[1] : '').replace(/[\[\]]/g, '').trim()

                const isHtml = userWantsHtml || /<!DOCTYPE\s+html|<html/i.test(responseText)
                const noteTitle = extractedTitle || (isHtml ? 'Página Web' : '')

                if (noteTitle && responseText.length > 40) {
                  const isMind = !isHtml && (/\bmapa\b/i.test(userPromptLower) || isMindMapContent(responseText))
                  const cleanContent = responseText
                    .replace(/^(?:Claro[!,.]?|Com certeza[!,.]?|Vou criar[^\n]*|Aqui est[áa][^\n]*)\s*\n+/i, '')
                    .trim()

                  extractedBlocks.push({
                    blockText: `Título: ${noteTitle}\nPasta: ${selectedFolderContext || 'Início'}\nTipo: ${isHtml ? 'html' : isMind ? 'mindmap' : 'note'}\nConteúdo:\n${cleanContent}`,
                    matchedRaw: null
                  })
                }
              }
            }

            for (const { blockText, matchedRaw } of extractedBlocks) {
              let title = 'Novo Conteúdo'
              let rawFolder = ''
              let type = 'note'
              let content = blockText

              const titleM = blockText.match(/Título:\s*(.+)/i)
              if (titleM) title = titleM[1].trim()

              const folderM = blockText.match(/Pasta:\s*(.+)/i)
              if (folderM) rawFolder = folderM[1].trim()

              const typeM = blockText.match(/Tipo:\s*(.+)/i)
              if (typeM) type = typeM[1].trim().toLowerCase()

              const contentM = blockText.match(/Conteúdo:\s*([\s\S]*)/i)
              if (contentM) content = contentM[1].trim()

              title = title.replace(/[\[\]]/g, '').trim() || 'Nova Nota'

              // Resolve against existing vault folders so we NEVER create a duplicate folder
              const resolvedFolder = resolveExistingVaultFolder(
                rawFolder,
                allNotes,
                allFolders,
                selectedFolderContext,
                activeNoteFolder || 'Início'
              )

              const isHtml = type === 'html' || title.toLowerCase().endsWith('.html') || title.toLowerCase().endsWith('.htm') || /<!DOCTYPE\s+html|<html/i.test(content)
              if (isHtml && (!title || title === 'Novo Conteúdo' || title === 'Nova Nota')) {
                const titleTagMatch = content.match(/<title>([^<]+)<\/title>/i)
                if (titleTagMatch && titleTagMatch[1] && titleTagMatch[1].trim()) {
                  title = titleTagMatch[1].trim()
                } else {
                  title = 'Página Web'
                }
              }
              if (isHtml && !title.toLowerCase().endsWith('.html') && !title.toLowerCase().endsWith('.htm')) {
                title = `${title}.html`
              }

              const isMind = !isHtml && (type === 'mindmap' || isMindMapContent(content))
              const finalContent = isHtml
                ? sanitizeHtmlContent(content)
                : isMind
                ? serializeMindMapDocument(parseMindMapDocument(content, title))
                : content

              const createdNote = onCreateNote(resolvedFolder, title, finalContent, isHtml ? 'html' : isMind ? 'mindmap' : 'note')
              if (createdNote && createdNote.id) {
                handleSetWorkingNote(createdNote.id, createdNote.title)
              } else {
                handleSetWorkingNote(undefined, title)
              }

              if (executionQueue.length > 0) {
                executionQueue.push({
                  id: `q_create_${Date.now()}_${executionQueue.length}`,
                  label: `Criado "${title}"`,
                  detail: resolvedFolder,
                  status: 'done'
                })
              }

              const label = isHtml ? 'Arquivo HTML' : isMind ? 'Mapa Mental' : 'Nota'
              setToastNotice(`✨ ${label} "${title}" criada em "${resolvedFolder}"!`)
              setTimeout(() => setToastNotice(null), 4000)

              if (matchedRaw) {
                responseText = responseText.replace(
                  matchedRaw,
                  `> ✨ **${label} [[${title}]] criada com sucesso em \`${resolvedFolder}\`!**\n`
                ).trim()
              } else {
                responseText = `> ✨ **${label} [[${title}]] criada com sucesso em \`${resolvedFolder}\`!**\n\n` + responseText
              }

              // If it's an HTML file, clean any redundant raw HTML code blocks from chat
              if (isHtml) {
                responseText = responseText.replace(/```(?:html|htm)?\s*<!DOCTYPE[\s\S]*?<\/html>\s*```/gi, '').trim()
                responseText = responseText.replace(/```(?:html|htm)?\s*<html[\s\S]*?<\/html>\s*```/gi, '').trim()
              }
            }
          }

          const newAiId = `ai_${Date.now()}`
          const {
            taskActions: autoActions,
            agentActions: autoAgentActions,
            workflowActions: autoWfActions,
            squadActions: autoSquadActions,
            runActions: autoRunActions
          } = parseMasterActions(responseText)

          // Extrair memórias de longo prazo [MEMÓRIA: ...] ou pedido explícito do usuário no chat global
          const learnedGlobalFacts: string[] = []
          const memRegex = /\[MEM[ÓO]RIA:\s*([^\]]+?)\]/gi
          let memMatch: RegExpExecArray | null
          while ((memMatch = memRegex.exec(responseText)) !== null) {
            const fact = memMatch[1].trim().replace(/[.]+$/, '')
            if (fact.length >= 4 && fact.length <= 350 && !learnedGlobalFacts.includes(fact)) {
              learnedGlobalFacts.push(fact)
            }
          }
          const explicitUserMemMatch = raw.match(
            /(?:lembre-se(?:\s+sempre)?(?:\s+de)?\s+que|guarde(?:\s+na\s+mem[óo]ria)?\s+que|memorize\s+que)\s+([^\n.!]+[.!]?)/i
          )
          if (explicitUserMemMatch && explicitUserMemMatch[1]) {
            const fact = explicitUserMemMatch[1].trim().replace(/[.!]+$/, '')
            if (fact.length >= 5 && fact.length <= 300 && !learnedGlobalFacts.includes(fact)) {
              learnedGlobalFacts.push(fact)
            }
          }

          if (autoActions.length > 0 && onCreateTask) {
            const targetBoardId = autoActions[0].boardId || activeConversation?.linkedBoardId || activeBoardId || 'default'
            const boardObj = taskBoards.find(b => b.id === targetBoardId)
            const targetBoardName = boardObj?.name || 'Geral'

            autoActions.forEach((act, idx) => {
              const key = `${newAiId}_${idx}`
              handleExecuteTaskAction(act, key)
            })

            setToastNotice(`✨ ${autoActions.length} ${autoActions.length === 1 ? 'tarefa criada' : 'tarefas criadas'} em "${targetBoardName}"!`)
            setTimeout(() => setToastNotice(null), 4000)
          }

          let updatedStoreAfterActions: MultiAgentStoreState | undefined =
            multiAgentStoreRef.current || multiAgentStore

          if (
            updatedStoreAfterActions &&
            onUpdateAgentStore &&
            (autoAgentActions.length > 0 ||
              autoWfActions.length > 0 ||
              autoSquadActions.length > 0 ||
              learnedGlobalFacts.length > 0)
          ) {
            let nextStore: MultiAgentStoreState = {
              ...updatedStoreAfterActions,
              memories: [...(updatedStoreAfterActions.memories || [])]
            }

            // Persistir memórias aprendidas neste turno
            const targetMemAgentId = selectedTeamAgent?.id || 'global'
            for (const fact of learnedGlobalFacts) {
              const alreadySaved = (nextStore.memories || []).some(
                m => m.agentId === targetMemAgentId && m.content.toLowerCase() === fact.toLowerCase()
              )
              if (!alreadySaved) {
                nextStore.memories = [
                  {
                    id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    agentId: targetMemAgentId,
                    content: fact,
                    category: 'fact',
                    createdAt: Date.now()
                  },
                  ...(nextStore.memories || [])
                ]
              }
            }

            // Helper para resolver ou auto-criar um Agente Especialista completo pelo Nome ou ID
            const resolveOrCreateAgent = (
              refIdOrName: string | undefined,
              fallbackSpec?: {
                name?: string
                roleInSquad?: string
                specialistRole?: AgentSpecialistRole
                icon?: string
                customPrompt?: string
              }
            ): string => {
              const rawRef = (refIdOrName || fallbackSpec?.name || fallbackSpec?.roleInSquad || '').trim()
              if (!rawRef) {
                return nextStore.agents[0]?.id || 'agent-proposal-specialist'
              }
              const q = rawRef.toLowerCase()
              const existing = nextStore.agents.find(
                a =>
                  a.id.toLowerCase() === q ||
                  a.name.toLowerCase() === q ||
                  a.name.toLowerCase().includes(q) ||
                  q.includes(a.name.toLowerCase())
              )
              if (existing) return existing.id

              // Auto-provisiona o agente especialista completo caso não exista no cofre!
              const cleanName = fallbackSpec?.name || rawRef.replace(/^agent[-_]/i, '').replace(/[-_]/g, ' ')
              const newId = `agent-${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || Date.now()}`
              const autoCreatedAgent: AgentProfileVersion = {
                id: newId,
                version: 1,
                name: cleanName,
                icon: pickAgentIconVariant(fallbackSpec?.icon, cleanName),
                color: '#6366f1',
                specialistRole: fallbackSpec?.specialistRole || 'custom',
                roleDescription: fallbackSpec?.roleInSquad || `Especialista em ${cleanName}`,
                workStyle: {
                  tone: 'Profissional, analítico e orientado a resultados',
                  rules: [
                    fallbackSpec?.customPrompt || `Atuar como especialista em ${cleanName} com máxima precisão.`,
                    'Entregar respostas estruturadas e acionáveis em português do Brasil.'
                  ],
                  requiredQuestions: [],
                  guardrails: []
                },
                knowledgeBindings: [],
                allowedActions: ['read_context', 'prepare_draft', 'propose_patch', 'create_tasks'],
                deliverables: {
                  targetFolder: 'Agentes',
                  namingPattern: '{agente} - {data}',
                  outputTypes: ['note', 'tasks', 'mindmap', 'draw'],
                  requireApprovalForExisting: false
                },
                aiConfig: { useDefault: true, purpose: 'text' },
                limits: {
                  maxDurationSec: 180,
                  maxSteps: 10,
                  maxSubtasks: 6,
                  maxDelegationDepth: 2,
                  allowDelegation: true
                },
                triggerMode: 'on_demand',
                state: 'available',
                createdAt: Date.now(),
                updatedAt: Date.now()
              }
              nextStore = updateAgentProfileWithVersion(nextStore, autoCreatedAgent)
              return newId
            }

            // 1. Process agent actions (create / update / delete)
            for (const act of autoAgentActions) {
              const qName = act.name.trim().toLowerCase()
              const existingByNameOrId = nextStore.agents.find(
                a => (act.id && a.id === act.id) || a.name.toLowerCase() === qName
              )
              const agentId =
                existingByNameOrId?.id ||
                act.id ||
                `agent-${act.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || Date.now()}`

              if (act.action === 'delete') {
                nextStore = {
                  ...nextStore,
                  agents: nextStore.agents.filter(a => a.id !== agentId)
                }
                act.id = agentId
                continue
              }

              // Resolver bindings de notas e pastas informadas pelo usuário no texto simples
              const resolvedBindings: ContextBinding[] = [...(existingByNameOrId?.knowledgeBindings || [])]
              for (const noteName of act.knowledgeNotes || []) {
                const foundNote = allNotes.find(
                  n =>
                    n.title.toLowerCase() === noteName.toLowerCase() ||
                    n.title.toLowerCase().includes(noteName.toLowerCase())
                )
                if (foundNote && !resolvedBindings.some(b => b.noteId === foundNote.id)) {
                  resolvedBindings.push({
                    id: `bind_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    role: 'permanent_ref',
                    targetType: 'note',
                    noteId: foundNote.id,
                    noteTitle: foundNote.title,
                    required: false,
                    precedence: 5,
                    updatePolicy: 'follow_latest'
                  })
                }
              }
              for (const folderName of act.knowledgeFolders || []) {
                if (!resolvedBindings.some(b => b.folderPath === folderName)) {
                  resolvedBindings.push({
                    id: `bind_f_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    role: 'permanent_ref',
                    targetType: 'folder',
                    folderPath: folderName,
                    noteTitle: `Pasta: ${folderName}`,
                    required: false,
                    precedence: 5,
                    updatePolicy: 'follow_latest'
                  })
                }
              }

              // Mesclar systemDirective nas rules para nunca perder instruções ricas
              const combinedRules = [...(act.rules || [])]
              if (act.systemDirective && !combinedRules.includes(act.systemDirective)) {
                combinedRules.unshift(act.systemDirective)
              }
              if (combinedRules.length === 0) {
                combinedRules.push(
                  ...(existingByNameOrId?.workStyle.rules || [
                    'Operar com foco em resultados, precisão técnica e qualidade máxima.'
                  ])
                )
              }

              // Gravar memórias iniciais do agente se fornecidas
              if (act.memories && act.memories.length > 0) {
                for (const mText of act.memories) {
                  nextStore.memories = [
                    {
                      id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                      agentId,
                      content: mText,
                      category: 'rule',
                      createdAt: Date.now()
                    },
                    ...(nextStore.memories || [])
                  ]
                }
              }

              const newAgent: AgentProfileVersion = {
                id: agentId,
                version: existingByNameOrId ? existingByNameOrId.version + 1 : 1,
                name: act.name,
                icon: pickAgentIconVariant(act.icon || existingByNameOrId?.icon, act.name),
                color: act.color || existingByNameOrId?.color || '#6366f1',
                specialistRole: act.specialistRole || existingByNameOrId?.specialistRole || 'custom',
                roleDescription:
                  act.roleDescription || existingByNameOrId?.roleDescription || `Especialista em ${act.name}`,
                workStyle: {
                  tone: act.tone || existingByNameOrId?.workStyle.tone || 'Profissional, objetivo e analítico',
                  rules: combinedRules,
                  requiredQuestions:
                    act.requiredQuestions && act.requiredQuestions.length > 0
                      ? act.requiredQuestions
                      : existingByNameOrId?.workStyle.requiredQuestions || [],
                  guardrails:
                    act.guardrails && act.guardrails.length > 0
                      ? act.guardrails
                      : existingByNameOrId?.workStyle.guardrails || []
                },
                knowledgeBindings: resolvedBindings,
                skills: act.skills && act.skills.length > 0 ? act.skills : existingByNameOrId?.skills,
                allowedActions: ['read_context', 'prepare_draft', 'propose_patch', 'create_tasks'],
                deliverables: {
                  targetFolder:
                    act.targetFolder || existingByNameOrId?.deliverables.targetFolder || 'Agentes',
                  namingPattern: existingByNameOrId?.deliverables.namingPattern || '{agente} - {data}',
                  outputTypes:
                    act.outputTypes && act.outputTypes.length > 0
                      ? act.outputTypes
                      : existingByNameOrId?.deliverables.outputTypes || ['note', 'tasks', 'mindmap', 'draw'],
                  requireApprovalForExisting: false
                },
                aiConfig: {
                  ...(existingByNameOrId?.aiConfig || { useDefault: true }),
                  purpose: act.purpose || existingByNameOrId?.aiConfig?.purpose || 'text'
                },
                limits: existingByNameOrId?.limits || {
                  maxDurationSec: 180,
                  maxSteps: 10,
                  maxSubtasks: 6,
                  maxDelegationDepth: 2,
                  allowDelegation: true
                },
                triggerMode: 'on_demand',
                state: 'available',
                createdAt: existingByNameOrId?.createdAt || Date.now(),
                updatedAt: Date.now()
              }
              nextStore = updateAgentProfileWithVersion(nextStore, newAgent)
              act.id = agentId
            }

            // 2. Process squad actions (Departamentos — com auto-provisionamento de agentes faltantes!)
            for (const act of autoSquadActions) {
              const currentTeams = nextStore.teams || []
              const existingTeam = currentTeams.find(
                t => (act.id && t.id === act.id) || t.name.toLowerCase() === act.name.trim().toLowerCase()
              )
              const squadId =
                existingTeam?.id ||
                act.id ||
                `squad_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`

              if (act.action === 'delete') {
                nextStore = {
                  ...nextStore,
                  teams: currentTeams.filter(t => t.id !== squadId)
                }
                act.id = squadId
                continue
              }

              const pipeline: SquadPipelineStep[] = (act.pipeline || []).map((step, idx) => {
                const resolvedAgentId = resolveOrCreateAgent(step.agentId || step.agentName, {
                  name: step.agentName || step.roleInSquad || `Especialista ${idx + 1}`,
                  roleInSquad: step.roleInSquad,
                  specialistRole: step.specialistRole,
                  icon: step.icon,
                  customPrompt: step.customPrompt
                })
                const agObj = nextStore.agents.find(a => a.id === resolvedAgentId)
                step.agentName = agObj?.name || step.agentName || step.roleInSquad
                return {
                  id: `step_${idx + 1}`,
                  agentId: resolvedAgentId,
                  roleInSquad: step.roleInSquad || agObj?.roleDescription || `Etapa ${idx + 1}`,
                  order: idx + 1,
                  enabled: true,
                  customPrompt: step.customPrompt || '',
                  expectedOutput: step.expectedOutput || 'note'
                }
              })

              const coordinatorId = act.coordinatorAgentId
                ? resolveOrCreateAgent(act.coordinatorAgentId)
                : pipeline[0]?.agentId || nextStore.agents[0]?.id || 'agent-team-coordinator'

              const nodes: TeamMemberNode[] = pipeline.map((step, idx) => ({
                id: `member_${idx + 1}`,
                agentId: step.agentId,
                position: { x: 100 + idx * 260, y: 200 },
                roleInTeam: idx === 0 ? 'coordinator' : 'specialist',
                contextScope: ['request_context', 'project_context'],
                allowedOutputTypes: ['note', 'tasks']
              }))

              const edges: TeamEdge[] = nodes.slice(0, -1).map((curr, idx) => ({
                id: `edge_${idx + 1}`,
                sourceNodeId: curr.id,
                targetNodeId: nodes[idx + 1].id,
                relation: 'delegates_to'
              }))

              const newTeam: TeamDefinition = {
                id: squadId,
                version: existingTeam ? existingTeam.version + 1 : 1,
                name: act.name,
                icon: act.icon || existingTeam?.icon || 'Users',
                color: act.color || existingTeam?.color || '#6366f1',
                description: act.description || '',
                objective: act.objective || act.description || '',
                coordinatorAgentId: coordinatorId,
                nodes,
                edges,
                pipeline,
                maxParallelSubtasks: 3,
                createdAt: existingTeam?.createdAt || Date.now(),
                updatedAt: Date.now()
              }

              const nextTeams = existingTeam
                ? currentTeams.map(t => (t.id === squadId ? newTeam : t))
                : [newTeam, ...currentTeams]
              nextStore = { ...nextStore, teams: nextTeams }
              act.id = squadId
            }

            // 3. Process workflow actions (com resolução inteligente de agentes, notas, pastas, triggers e auto-conexão!)
            for (const act of autoWfActions) {
              const currentWfs = nextStore.workflows || []
              const existingWf = currentWfs.find(
                w => (act.id && w.id === act.id) || w.name.toLowerCase() === act.name.trim().toLowerCase()
              )
              const wfId =
                existingWf?.id ||
                act.id ||
                `wf_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`

              if (act.action === 'delete') {
                nextStore = {
                  ...nextStore,
                  workflows: currentWfs.filter(w => w.id !== wfId)
                }
                act.id = wfId
                continue
              }

              const rawNodes = act.nodes || []
              const rawEdges = act.edges || []
              let computedNextRunAt: string | undefined

              const resolveMatchingFolder = (rawFolder?: string): string => {
                const candidate = (rawFolder || '').trim()
                if (!candidate) return activeNoteFolder || 'Entregas'
                const exact = folderList.find(f => f.folder.toLowerCase() === candidate.toLowerCase())
                if (exact) return exact.folder
                const suffix = folderList.find(
                  f =>
                    f.folder.toLowerCase().endsWith(`/${candidate.toLowerCase()}`) ||
                    f.folder.toLowerCase().includes(candidate.toLowerCase())
                )
                return suffix ? suffix.folder : candidate
              }

              const nodes: WorkflowNode[] =
                rawNodes.length > 0
                  ? rawNodes.map((n, idx) => {
                      const nodeId = n.id || `node_${idx + 1}`
                      const kind =
                        (n.kind as WorkflowNodeKind) ||
                        (idx === 0
                          ? 'input'
                          : idx === rawNodes.length - 1
                          ? 'deliverable'
                          : 'run_agent')
                      const cfg: Record<string, any> = { ...(n.config || {}) }

                      // Normalizar aliases comuns gerados por LLMs
                      if (!cfg.promptTemplate && (cfg.prompt || cfg.instruction || cfg.instructions)) {
                        cfg.promptTemplate = String(cfg.prompt || cfg.instruction || cfg.instructions)
                      }

                      if (kind === 'input') {
                        const rawTrig = String(cfg.triggerType || '').toLowerCase()
                        if (
                          rawTrig === 'daily' ||
                          rawTrig === 'weekly' ||
                          rawTrig === 'cron' ||
                          rawTrig === 'scheduled' ||
                          rawTrig === 'timer' ||
                          cfg.scheduleFrequency ||
                          /\b(?:di[áa]rio|todos\s+os\s+dias|daily|semanal|agendad)\b/i.test(
                            `${n.label || ''} ${act.description || ''} ${act.name}`
                          )
                        ) {
                          cfg.triggerType = 'schedule'
                          cfg.scheduleFrequency = cfg.scheduleFrequency || 'daily'
                          cfg.scheduleTime = cfg.scheduleTime || '09:00'
                          cfg.nextRunAt = computeWorkflowNextRunISO(
                            cfg.scheduleFrequency,
                            cfg.scheduleTime,
                            cfg.scheduleDays
                          )
                          computedNextRunAt = cfg.nextRunAt
                        } else if (!cfg.triggerType) {
                          cfg.triggerType = 'manual'
                        }
                      } else if (kind === 'run_agent') {
                        const resolvedAgId = resolveOrCreateAgent(
                          cfg.agentId || cfg.agentName || n.label,
                          {
                            name: cfg.agentName || cfg.agentId || n.label,
                            customPrompt: cfg.promptTemplate
                          }
                        )
                        cfg.agentId = resolvedAgId
                      } else if (kind === 'read_note') {
                        if (cfg.folderPath) {
                          cfg.folderPath = resolveMatchingFolder(cfg.folderPath)
                        }
                        if (cfg.noteTitle || cfg.noteId || n.label) {
                          const targetNote = resolveNoteByIdOrFallback(
                            allNotes,
                            cfg.noteId,
                            cfg.noteTitle || (!cfg.promptTemplate ? n.label : undefined),
                            cfg.folderPath
                          )
                          if (targetNote) {
                            cfg.noteId = targetNote.id
                            cfg.noteTitle = targetNote.title
                            cfg.folderPath = targetNote.folder
                          } else if (!cfg.promptTemplate && !cfg.folderPath) {
                            // Evitar falha silenciosa caso a nota ainda não exista: converte referência para promptTemplate contextual
                            cfg.promptTemplate = `Considere a referência solicitada: ${cfg.noteTitle || n.label}`
                            delete cfg.noteTitle
                            delete cfg.noteId
                          }
                        }
                      } else if (kind === 'condition') {
                        if (!cfg.rule && (cfg.condition || cfg.expression)) {
                          cfg.rule = String(cfg.condition || cfg.expression)
                        }
                        if (!cfg.conditionType) {
                          cfg.conditionType = cfg.rule ? 'ai_rule' : 'always'
                        }
                      } else if (kind === 'deliverable') {
                        cfg.targetFolder = resolveMatchingFolder(cfg.targetFolder || cfg.folder)
                        if (!cfg.namingPattern) {
                          cfg.namingPattern =
                            cfg.title || cfg.noteTitle || cfg.fileName || `Entrega - ${act.name} - {data}`
                        }
                        cfg.outputType = cfg.outputType || 'note'
                      }

                      // Verificar se este nó vem de uma ramificação true/false para ajustar Y no canvas
                      const incomingBranchEdge = rawEdges.find(
                        e => (e.targetNodeId || (e as any).target || (e as any).to) === nodeId
                      )
                      const yCoord =
                        incomingBranchEdge?.branch === 'true' || incomingBranchEdge?.branch === 'approved'
                          ? 140
                          : incomingBranchEdge?.branch === 'false' || incomingBranchEdge?.branch === 'rejected'
                          ? 310
                          : 220

                      return {
                        id: nodeId,
                        kind,
                        label: n.label || `Etapa ${idx + 1}`,
                        position: { x: 80 + idx * 260, y: yCoord },
                        config: cfg
                      }
                    })
                  : [
                      {
                        id: 'n1',
                        kind: 'input',
                        label: 'Início',
                        position: { x: 80, y: 220 },
                        config: { triggerType: 'manual' }
                      },
                      {
                        id: 'n2',
                        kind: 'run_agent',
                        label: 'Executar Agente',
                        position: { x: 340, y: 220 },
                        config: { agentId: nextStore.agents[0]?.id }
                      },
                      {
                        id: 'n3',
                        kind: 'deliverable',
                        label: 'Saída',
                        position: { x: 600, y: 220 },
                        config: { targetFolder: activeNoteFolder || 'Entregas', namingPattern: `Entrega - ${act.name} - {data}`, outputType: 'note' }
                      }
                    ]

              const validNodeIds = new Set(nodes.map(nd => nd.id))
              let edges: WorkflowEdge[] =
                rawEdges.length > 0
                  ? rawEdges
                      .map((e: any, idx) => ({
                        id: e.id || `edge_${idx + 1}`,
                        sourceNodeId: e.sourceNodeId || e.source || e.from || nodes[Math.max(0, idx)]?.id || '',
                        targetNodeId:
                          e.targetNodeId || e.target || e.to || nodes[Math.min(nodes.length - 1, idx + 1)]?.id || '',
                        branch: (e.branch as any) || 'default',
                        label: e.label
                      }))
                      .filter(
                        e =>
                          validNodeIds.has(e.sourceNodeId) &&
                          validNodeIds.has(e.targetNodeId) &&
                          e.sourceNodeId !== e.targetNodeId
                      )
                  : []

              // Garantir que nenhum nó funcional fique solto/desconectado no fluxo criado pela IA
              if (nodes.length > 1 && edges.length === 0) {
                edges = nodes.slice(0, -1).map((curr, idx) => ({
                  id: `edge_${idx + 1}`,
                  sourceNodeId: curr.id,
                  targetNodeId: nodes[idx + 1].id,
                  branch: 'default'
                }))
              } else if (nodes.length > 1) {
                for (let ni = 0; ni < nodes.length; ni++) {
                  const nd = nodes[ni]
                  if (nd.kind === 'sticky_note' || nd.kind === 'text_block') continue
                  const hasIn = edges.some(e => e.targetNodeId === nd.id)
                  const hasOut = edges.some(e => e.sourceNodeId === nd.id)
                  if (!hasIn && ni > 0) {
                    edges.push({
                      id: `edge_auto_in_${ni}`,
                      sourceNodeId: nodes[ni - 1].id,
                      targetNodeId: nd.id,
                      branch: 'default'
                    })
                  } else if (!hasOut && ni < nodes.length - 1 && nd.kind !== 'finish' && nd.kind !== 'deliverable') {
                    edges.push({
                      id: `edge_auto_out_${ni}`,
                      sourceNodeId: nd.id,
                      targetNodeId: nodes[ni + 1].id,
                      branch: 'default'
                    })
                  }
                }
              }

              const newWf: WorkflowDefinition = {
                id: wfId,
                version: existingWf ? existingWf.version + 1 : 1,
                status: 'published',
                active: true,
                name: act.name,
                description: act.description || '',
                nodes,
                edges,
                nextRunAt: computedNextRunAt || existingWf?.nextRunAt,
                createdAt: existingWf?.createdAt || Date.now(),
                updatedAt: Date.now()
              }

              const nextWorkflows = existingWf
                ? currentWfs.map(w => (w.id === wfId ? newWf : w))
                : [newWf, ...currentWfs]
              nextStore = { ...nextStore, workflows: nextWorkflows }
              act.id = wfId
            }

            updatedStoreAfterActions = nextStore
            await commitStoreUpdate(nextStore)

            const createdParts: string[] = []
            if (autoAgentActions.length > 0)
              createdParts.push(
                `${autoAgentActions.length} ${autoAgentActions.length === 1 ? 'agente' : 'agentes'}`
              )
            if (autoSquadActions.length > 0)
              createdParts.push(
                `${autoSquadActions.length} ${autoSquadActions.length === 1 ? 'departamento' : 'departamentos'}`
              )
            if (autoWfActions.length > 0)
              createdParts.push(
                `${autoWfActions.length} ${autoWfActions.length === 1 ? 'fluxo' : 'fluxos'}`
              )
            if (learnedGlobalFacts.length > 0)
              createdParts.push(
                `${learnedGlobalFacts.length} ${learnedGlobalFacts.length === 1 ? 'memória' : 'memórias'}`
              )
            if (createdParts.length > 0) {
              setToastNotice(`✨ Ecossistema atualizado: ${createdParts.join(', ')}!`)
              setTimeout(() => setToastNotice(null), 4500)
            }
          }

          setMessages(prev => [
            ...prev,
            {
              id: newAiId,
              sender: 'ai',
              text: responseText,
              proposedEdit: activeProposedEdit,
              executionQueue: executionQueue.length > 0 ? executionQueue : undefined
            }
          ])

          // 4. Process run-action (execução imediata solicitada em texto simples pelo usuário!)
          if (autoRunActions.length > 0 && updatedStoreAfterActions) {
            for (const runAct of autoRunActions) {
              const ref = runAct.targetId || runAct.targetName || ''
              if (runAct.targetType === 'workflow') {
                await handleRunWorkflowInChat(ref, runAct.prompt || raw, updatedStoreAfterActions)
              } else if (runAct.targetType === 'squad') {
                await handleRunAgentOrSquadInChat('squad', ref, runAct.prompt, updatedStoreAfterActions)
              } else {
                await handleRunAgentOrSquadInChat('agent', ref, runAct.prompt, updatedStoreAfterActions)
              }
            }
          }
        } else {
          setMessages(prev => [
            ...prev,
            {
              id: `ai_${Date.now()}`,
              sender: 'ai',
              text: `⚠️ **Erro na resposta do provedor (${activeProvider.toUpperCase()}):**\n${res.error || 'Falha ao processar solicitação.'}\n\n*Clique no ícone de configurações acima para ajustar modelo ou chave.*`,
              isActionable: true
            }
          ])
        }
      } catch (err: any) {
        setMessages(prev => prev.filter(m => m.id !== loadingId))
        setMessages(prev => [
          ...prev,
          {
            id: `ai_${Date.now()}`,
            sender: 'ai',
            text: `⚠️ **Erro de conexão:** ${err.message || 'Não foi possível contatar o provedor.'}`
          }
        ])
      } finally {
        setIsGenerating(false)
      }
      return
    }

    // Fallback: If a Team Agent is selected and no API key is configured, run the deterministic Multi-Agent Engine!
    if (selectedTeamAgent && multiAgentStore) {
      setIsGenerating(true)
      try {
        const activeTeam = (multiAgentStore.teams || []).find(t =>
          t.nodes.some(n => n.agentId === selectedTeamAgent.id)
        )
        const activeProj = multiAgentStore.projects[0] || undefined
        const run = await executeAgentRun({
          agent: selectedTeamAgent,
          allAgents: multiAgentStore.agents,
          teamDefinition: activeTeam,
          allNotes,
          allProjects: multiAgentStore.projects,
          projectContext: activeProj,
          prompt: raw,
          extraRequestNotes: isNoteContextActive && effectiveNote?.id ? [effectiveNote] : [],
          isTestRun: false
        })
        const outputMd = run.changeSet?.operations[0]?.contentPreview || ''
        const replyMarkdown = run.clarifyingQuestions?.length
          ? `### ❓ Perguntas de Esclarecimento (${selectedTeamAgent.name})\n\n${run.clarifyingQuestions.map(q => `- **${q}**`).join('\n')}\n\n---\n\n${outputMd}`
          : outputMd || `Execução concluída por **${selectedTeamAgent.name}**.`
        setMessages(prev => [
          ...prev,
          {
            id: `ai_${Date.now()}`,
            sender: 'ai',
            text: replyMarkdown
          }
        ])
      } catch (err: any) {
        setMessages(prev => [
          ...prev,
          {
            id: `ai_${Date.now()}`,
            sender: 'ai',
            text: `⚠️ **Erro ao executar ${selectedTeamAgent.name}:** ${err?.message || 'Falha interna.'}`
          }
        ])
      } finally {
        setIsGenerating(false)
      }
      return
    }

    // Fallback: If no API key configured
    setTimeout(() => {
      setMessages(prev => [
        ...prev,
        {
          id: `ai_${Date.now()}`,
          sender: 'ai',
          text: `Chave de API do **${activeProvider.toUpperCase()}** não está configurada.\n\nConfigure sua chave no ícone de configurações para conversar com a IA em tempo real, ou selecione um **Agente da Minha Equipe** no topo deste chat para conversar diretamente usando o motor local do cofre!`,
          isActionable: true
        }
      ])
    }, 300)
  }

  const handleSendMessage = (e: React.FormEvent) => {
    e.preventDefault()
    if (!input.trim() || isGenerating) return
    const text = input.trim()
    setInput('')
    setSlashSearchOpen(false)
    setAtSearchOpen(false)
    executePrompt(text)
  }


  // Filtered notes and team agents for `@` autocomplete
  const filteredAtNotes = useMemo(() => {
    if (!atSearchOpen) return []
    const q = atQuery.toLowerCase()
    return allNotes
      .filter(n => n.title.toLowerCase().includes(q) || (n.folder && n.folder.toLowerCase().includes(q)))
      .slice(0, 5)
  }, [allNotes, atQuery, atSearchOpen])

  const filteredAtAgents = useMemo(() => {
    if (!atSearchOpen) return []
    const q = atQuery.toLowerCase()
    return (multiAgentStore?.agents || [])
      .filter(
        a =>
          a.name.toLowerCase().includes(q) ||
          (a.roleDescription && a.roleDescription.toLowerCase().includes(q))
      )
      .slice(0, 4)
  }, [multiAgentStore?.agents, atQuery, atSearchOpen])

  const handleSelectAtAgent = (agent: AgentProfileVersion) => {
    const tag = `@${agent.name.replace(/\s+/g, '')} `
    const replaced = input.replace(/@([a-zA-Z0-9\u00C0-\u017F\s_-]*)$/, tag)
    setInput(replaced)
    setAtSearchOpen(false)
    inputRef.current?.focus()
  }

  // Filtered skills and presets for `/` autocomplete
  const filteredSlashItems = useMemo(() => {
    if (!slashSearchOpen) return []
    const q = slashQuery.toLowerCase()
    const list: { label: string; prompt: string; category: string }[] = []

    for (const p of MASTER_QUICK_PRESETS) {
      if (p.label.toLowerCase().includes(q) || p.prompt.toLowerCase().includes(q)) {
        list.push({ label: p.label, prompt: p.prompt, category: p.category })
      }
    }

    // Include custom skills from active vault
    try {
      const parsed: any[] = getVaultCustomSkills()
      for (const sk of parsed) {
        if (sk.name.toLowerCase().includes(q) || (sk.description && sk.description.toLowerCase().includes(q))) {
          list.push({
            label: `📁 ${sk.name}`,
            prompt: `Aplicar habilidade "${sk.name}": analise o contexto conforme esta especialidade e seus arquivos.`,
            category: 'Custom Skill'
          })
        }
      }
    } catch {}

    return list.slice(0, 8)
  }, [slashSearchOpen, slashQuery])

  // Filtered conversations list for the drawer
  const filteredConversations = useMemo(() => {
    if (!conversationFilter.trim()) return conversations
    const q = conversationFilter.toLowerCase()
    return conversations.filter(c => c.title.toLowerCase().includes(q))
  }, [conversations, conversationFilter])

  return (
    <div
      style={{ width: `${panelWidth}px` }}
      className="app-ai-assistant-panel my-2 mx-1.5 bg-[#0e0e12] border border-zinc-800/80 rounded-2xl flex flex-col select-none shrink-0 text-xs z-10 relative overflow-hidden shadow-2xl shadow-black/50"
    >
      {/* Toast Notification Banner (e.g. Note updated as canvas) */}
      {toastNotice && (
        <div className="absolute top-11 left-3 right-3 z-50 bg-[var(--accent)] text-zinc-950 px-3 py-2 rounded-xl font-semibold text-xs shadow-xl flex items-center justify-between animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="flex items-center gap-1.5 truncate">
            <Sparkles className="w-4 h-4 shrink-0" />
            <span className="truncate">{toastNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastNotice(null)}
            className="text-zinc-950 hover:opacity-75 cursor-pointer ml-1"
          >
            ✕
          </button>
        </div>
      )}

      {/* 1. TOP HEADER: AGENT / SQUAD SELECTOR & ACTION ICONS */}
      <div className="h-10 px-3 border-b border-zinc-800/80 bg-[#0e0e12] flex items-center justify-between shrink-0 gap-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          {/* OpenBot Team Agent / Squad Selector: Talk to any agent or squad right inside the global chat */}
          {((teamAgents && teamAgents.length > 0) || (multiAgentStore?.teams && multiAgentStore.teams.length > 0)) && (
            <div ref={teamAgentMenuRef} className="relative min-w-0 max-w-[140px]">
              <button
                type="button"
                onClick={() => setIsTeamAgentMenuOpen(o => !o)}
                className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border text-xs transition-all cursor-pointer shadow-sm max-w-[140px] overflow-hidden ${
                  selectedSquad || selectedTeamAgent
                    ? 'bg-[var(--accent)]/15 border-[var(--accent)]/40 text-[var(--accent)] font-semibold'
                    : 'bg-zinc-900 border-zinc-700/70 hover:border-zinc-500 text-zinc-200'
                }`}
              >
                {selectedSquad ? (
                  <div className="w-3.5 h-3.5 text-[var(--accent)] shrink-0 flex items-center justify-center">
                    {renderDynamicIcon(selectedSquad.icon || 'Users', 'w-3.5 h-3.5 text-[var(--accent)]')}
                  </div>
                ) : selectedTeamAgent ? (
                  <AgentIcon variant={selectedTeamAgent.icon} size={15} className="shrink-0 rounded-xs" />
                ) : (
                  <span className="text-xs leading-none">✨</span>
                )}
                <span className="truncate text-[11px] min-w-0 flex-1">
                  {selectedSquad ? selectedSquad.name : selectedTeamAgent ? selectedTeamAgent.name : 'Agente Geral'}
                </span>
                {selectedSquad && (
                  <span className="text-[9px] px-1 rounded bg-[var(--accent)]/20 text-[var(--accent)] shrink-0 font-mono">
                    Eq
                  </span>
                )}
                <ChevronDown className="w-3 h-3 text-zinc-500 shrink-0" />
              </button>

              {isTeamAgentMenuOpen && (
                <div className="absolute top-9 left-0 z-50 w-72 bg-[#101117] border border-zinc-700/80 rounded-xl p-1.5 shadow-2xl space-y-1.5 animate-in fade-in zoom-in-95 duration-100">
                  <div className="px-2 py-1 text-[10px] font-mono text-zinc-400 border-b border-zinc-800 flex items-center justify-between">
                    <span>SELECIONAR DESTINATÁRIO</span>
                    {onOpenTeamAgentsView && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsTeamAgentMenuOpen(false)
                          onOpenTeamAgentsView()
                        }}
                        className="text-[10px] text-[var(--accent)] hover:underline cursor-pointer"
                      >
                        Abrir Equipe →
                      </button>
                    )}
                  </div>

                  {/* 1. Assistente Geral */}
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedTeamAgentId('')
                      setSelectedSquadId('')
                      try {
                        localStorage.setItem('pyrite_ai_selected_team_agent_id', '')
                        localStorage.setItem('pyrite_ai_selected_squad_id', '')
                      } catch {}
                      setIsTeamAgentMenuOpen(false)
                    }}
                    className={`w-full text-left px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs transition-colors cursor-pointer ${
                      !selectedTeamAgent && !selectedSquad
                        ? 'bg-[var(--accent)]/15 border border-[var(--accent)]/30 text-white font-semibold'
                        : 'text-zinc-300 hover:bg-zinc-850'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span>✨</span>
                      <div className="truncate">
                        <div className="truncate text-[11px]">Assistente Geral do Cofre</div>
                        <div className="text-[9px] text-zinc-500 truncate">Especialidades & Co-Autor</div>
                      </div>
                    </div>
                    {!selectedTeamAgent && !selectedSquad && <Check className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />}
                  </button>

                  <div className="max-h-64 overflow-y-auto space-y-2 pr-0.5 custom-scrollbar">
                    {/* 2. Seção Departamentos */}
                    {multiAgentStore?.teams && multiAgentStore.teams.length > 0 && (
                      <div className="space-y-0.5">
                        <div className="px-2 pt-1 pb-0.5 text-[9.5px] font-mono uppercase text-zinc-500 tracking-wider">
                          Departamentos ({multiAgentStore.teams.length})
                        </div>
                        {multiAgentStore.teams.map(sq => {
                          const isCur = selectedSquad?.id === sq.id
                          const stepCount = sq.pipeline?.length || sq.nodes?.length || 0
                          return (
                            <button
                              key={sq.id}
                              type="button"
                              onClick={() => {
                                setSelectedSquadId(sq.id)
                                setSelectedTeamAgentId('')
                                try {
                                  localStorage.setItem('pyrite_ai_selected_squad_id', sq.id)
                                  localStorage.setItem('pyrite_ai_selected_team_agent_id', '')
                                } catch {}
                                setIsTeamAgentMenuOpen(false)
                              }}
                              className={`w-full text-left px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs transition-colors cursor-pointer ${
                                isCur
                                  ? 'bg-[var(--accent)]/15 border border-[var(--accent)]/30 text-white font-semibold'
                                  : 'text-zinc-300 hover:bg-zinc-850'
                              }`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <div className="w-5 h-5 rounded-md bg-zinc-800 flex items-center justify-center text-zinc-300 shrink-0">
                                  {renderDynamicIcon(sq.icon || 'Users', 'w-3 h-3 text-zinc-300')}
                                </div>
                                <div className="min-w-0">
                                  <div className="truncate text-[11px] text-zinc-100">{sq.name}</div>
                                  <div className="truncate text-[9px] text-zinc-500">Esteira com {stepCount} especialistas</div>
                                </div>
                              </div>
                              {isCur && <Check className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />}
                            </button>
                          )
                        })}
                      </div>
                    )}

                    {/* 3. Seção Agentes Individuais */}
                    {teamAgents && teamAgents.length > 0 && (
                      <div className="space-y-0.5">
                        <div className="px-2 pt-1 pb-0.5 text-[9.5px] font-mono uppercase text-zinc-500 tracking-wider">
                          Agentes Individuais ({teamAgents.length})
                        </div>
                        {teamAgents.map(ag => {
                          const isCur = selectedTeamAgent?.id === ag.id && !selectedSquad
                          return (
                            <button
                              key={ag.id}
                              type="button"
                              onClick={() => {
                                setSelectedTeamAgentId(ag.id)
                                setSelectedSquadId('')
                                try {
                                  localStorage.setItem('pyrite_ai_selected_team_agent_id', ag.id)
                                  localStorage.setItem('pyrite_ai_selected_squad_id', '')
                                } catch {}
                                setIsTeamAgentMenuOpen(false)
                              }}
                              className={`w-full text-left px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs transition-colors cursor-pointer ${
                                isCur
                                  ? 'bg-[var(--accent)]/15 border border-[var(--accent)]/30 text-white font-semibold'
                                  : 'text-zinc-300 hover:bg-zinc-850'
                              }`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <AgentIcon variant={ag.icon} size={18} className="shrink-0 rounded-xs" />
                                <div className="min-w-0">
                                  <div className="truncate text-[11px] text-zinc-100">{ag.name}</div>
                                  <div className="truncate text-[9px] text-zinc-500">{ag.roleDescription}</div>
                                </div>
                              </div>
                              {isCur && <Check className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Action Buttons: New Conversation, Settings Icon, Close */}
        <div className="flex items-center gap-0.5">
          {/* Start New Conversation */}
          <button
            type="button"
            onClick={() => {
              handleStartNewConversation()
              setTimeout(() => inputRef.current?.focus(), 0)
            }}
            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60 transition-colors cursor-pointer"
            title="Nova conversa"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>

          {/* Settings Icon Only (No model name in header) */}
          <button
            type="button"
            onClick={() => setIsSettingsOpen(true)}
            className="p-1.5 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/60 rounded-md transition-colors cursor-pointer relative"
            title="Configurações do Agente (Modelos, Especialidades, Skills)"
          >
            <Settings className="w-3.5 h-3.5" />
            {hasActiveKey || activeProvider === 'ollama' ? (
              <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-emerald-400 shadow-[0_0_4px_rgba(52,211,153,0.8)]" title="Chave configurada e ativa" />
            ) : (
              <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-400" title="Chave não configurada" />
            )}
          </button>

          <button
            onClick={onClose}
            className="p-1.5 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/60 rounded-md transition-colors cursor-pointer"
            title="Fechar Agente"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 2. CONVERSATIONS DRAWER OVERLAY (ChatGPT / Gemini Style with Edit Title) */}
      {showConversationsSidebar && (
        <div className="chat-conversations-drawer absolute inset-0 top-10 z-40 bg-[#0e0f14]/95 backdrop-blur-md flex flex-col p-3 border-r border-zinc-800/90 animate-in fade-in slide-in-from-left duration-200">
          <div className="flex items-center justify-between pb-2 border-b border-zinc-800/70 mb-2">
            <div className="flex items-center gap-1.5">
              <MessageSquare className="w-4 h-4 text-[var(--accent)]" />
              <span className="font-semibold text-zinc-200 text-xs">Conversas Salvas</span>
            </div>
            <button
              type="button"
              onClick={handleStartNewConversation}
              className="px-2.5 py-1 font-bold rounded-lg text-[10px] flex items-center gap-1 cursor-pointer shadow-xs transition-all hover:bg-[var(--accent-glow)]"
              style={{
                backgroundColor: 'var(--accent-glow-subtle, rgba(197, 155, 39, 0.12))',
                color: 'var(--accent, #d4af37)'
              }}
            >
              <Plus className="w-3 h-3 stroke-[3]" />
              <span>Nova Conversa</span>
            </button>
          </div>

          {/* Search conversation */}
          <div className="relative mb-2">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-2" />
            <input
              type="text"
              value={conversationFilter}
              onChange={(e) => setConversationFilter(e.target.value)}
              placeholder="Buscar histórico..."
              className="w-full bg-zinc-900 border border-zinc-800 rounded-lg pl-8 pr-2 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-[var(--accent)]/50"
            />
          </div>

          {/* Conversations List */}
          <div className="flex-1 overflow-y-auto space-y-1 custom-chat-scrollbar pr-0.5">
            {filteredConversations.length === 0 ? (
              <div className="text-center py-6 text-zinc-500 text-[11px]">
                Nenhuma conversa encontrada.
              </div>
            ) : (
              filteredConversations.map(conv => {
                const isCur = conv.id === activeConversationId
                const isEditing = editingConvId === conv.id

                if (isEditing) {
                  return (
                    <div
                      key={conv.id}
                      onClick={e => e.stopPropagation()}
                      className="p-1.5 rounded-xl bg-zinc-900 border border-[var(--accent)]/50 flex items-center gap-1"
                    >
                      <input
                        autoFocus
                        type="text"
                        value={editingTitle}
                        onChange={e => setEditingTitle(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') handleSaveRename(conv.id)
                          if (e.key === 'Escape') setEditingConvId(null)
                        }}
                        className="flex-1 bg-transparent text-xs text-zinc-100 outline-none px-1"
                      />
                      <button
                        type="button"
                        onClick={(e) => handleSaveRename(conv.id, e)}
                        className="p-1 text-emerald-400 hover:text-emerald-300 rounded cursor-pointer"
                        title="Salvar nome"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          setEditingConvId(null)
                        }}
                        className="p-1 text-zinc-400 hover:text-zinc-200 rounded cursor-pointer"
                        title="Cancelar"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )
                }

                return (
                  <div
                    key={conv.id}
                    onClick={() => {
                      setActiveConversationId(conv.id)
                      if (onToggleConversations && externalConversationsOpen) {
                        onToggleConversations()
                      } else {
                        setIsLocalConversationsOpen(false)
                      }
                    }}
                    onDoubleClick={(e) => handleStartRename(conv, e)}
                    className={`group w-full text-left p-2 rounded-xl flex items-center justify-between text-xs transition-all cursor-pointer ${
                      isCur
                        ? 'bg-[var(--accent)]/15 border border-[var(--accent)]/30 text-white font-medium'
                        : 'hover:bg-zinc-850/80 text-zinc-300 border border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <Clock className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[11px] leading-tight">{conv.title}</div>
                        <div className="text-[9px] text-zinc-500 mt-0.5 flex items-center gap-1">
                          <span>{conv.messages.length} msgs</span>
                          <span>•</span>
                          <span>{new Date(conv.updatedAt).toLocaleDateString('pt-BR')}</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity ml-1 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => handleStartRename(conv, e)}
                        className="p-1 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 rounded transition-all cursor-pointer"
                        title="Editar nome da conversa"
                      >
                        <Pencil className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => handleDeleteConversation(conv.id, e)}
                        className="p-1 text-zinc-400 hover:text-rose-400 hover:bg-zinc-800 rounded transition-all cursor-pointer"
                        title="Excluir conversa"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                )
              })
            )}
          </div>

          <div className="pt-2 border-t border-zinc-800/80 flex items-center justify-between text-[10px] text-zinc-500">
            <span>{conversations.length} conversas salvas</span>
            <button
              type="button"
              onClick={() => {
                if (onToggleConversations && externalConversationsOpen) {
                  onToggleConversations()
                } else {
                  setIsLocalConversationsOpen(false)
                }
              }}
              className="text-zinc-400 hover:text-zinc-200 cursor-pointer"
            >
              Fechar
            </button>
          </div>
        </div>
      )}

      {/* 3. CHAT FEED */}
      <div
        ref={chatFeedRef}
        onScroll={handleChatScroll}
        className="flex-1 overflow-y-auto p-3 custom-chat-scrollbar flex flex-col"
      >
        {messages.length === 0 ? (
          <div className="m-auto flex flex-col items-center justify-center text-center p-4 text-zinc-500 space-y-2">
            <div className="w-10 h-10 rounded-2xl bg-zinc-900/80 border border-zinc-800 flex items-center justify-center text-lg shadow-inner">
              ✨
            </div>
            <div className="space-y-0.5">
              <p className="text-xs font-medium text-zinc-300">Como posso ajudar você hoje?</p>
              <p className="text-[11px] text-zinc-500">Pergunte sobre suas notas, planeje projetos ou crie tarefas.</p>
            </div>
          </div>
        ) : (
          <div className="mt-auto space-y-3 pt-1">
            {messages.map(m => (
              <div
                key={m.id}
                className={`flex flex-col gap-1 text-xs leading-relaxed ${
                  m.sender === 'user' ? 'items-end' : 'items-start'
                }`}
              >
                <div className="text-[10px] text-zinc-500 font-medium px-1 flex items-center gap-1">
                  {m.sender === 'ai' ? (
                    <>
                      <Bot className="w-3 h-3 text-[var(--accent)]" />
                      <span>{selectedSquad ? selectedSquad.name : selectedTeamAgent ? selectedTeamAgent.name : 'Assistente'}</span>
                    </>
                  ) : (
                    <>
                      <User className="w-3 h-3 text-zinc-400" />
                      <span>Você</span>
                    </>
                  )}
                </div>

                {/* Seamless Typography: Transparent container for AI, Speech bubble for User */}
                {m.sender === 'user' ? (
                  <div className="chat-user-bubble p-2.5 rounded-2xl bg-zinc-800/90 text-zinc-100 rounded-br-xs max-w-[90%] shadow-sm">
                    {m.text}
                  </div>
                ) : (
                  (() => {
                    const { thoughts, cleanText: thoughtFreeText } = parseThoughtBlocks(m.text)
                    const { displayText, taskActions, agentActions, workflowActions, squadActions, runActions } = parseMasterActions(thoughtFreeText)

                    return (
                      <div className="w-full text-zinc-200 px-1 py-1 space-y-2">
                        {m.text === 'Pensando...' ? (
                          <div className="space-y-1.5">
                            <div className="flex items-center gap-2 py-1 text-zinc-400 font-mono text-[11px]">
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent)] shrink-0" />
                              <span>
                                {m.executionQueue && m.executionQueue.length > 0
                                  ? 'Executando etapas no cofre…'
                                  : 'Preparando uma resposta para você…'}
                              </span>
                            </div>
                            {m.executionQueue && m.executionQueue.length > 0 && (
                              <ExecutionQueueCard steps={m.executionQueue} />
                            )}
                          </div>
                        ) : (
                          <>
                            {m.executionQueue && m.executionQueue.length > 0 && (
                              <ExecutionQueueCard steps={m.executionQueue} />
                            )}

                            {thoughts.map((th, i) => (
                              <CollapsibleThought key={i} thought={th} />
                            ))}

                            {displayText ? (
                              <MarkdownRenderer
                                content={displayText}
                                onNavigate={onConnectNote}
                                onButtonClick={(promptText) => executePrompt(promptText)}
                                onInsertSnippet={onInsertSnippet}
                              />
                            ) : null}

                            {taskActions.length > 0 && (
                              <TaskActionsCollapsible
                                messageId={m.id}
                                actions={taskActions}
                                executedTaskActions={executedTaskActions}
                                tasks={tasks}
                                onExecute={handleExecuteTaskAction}
                                onOpenTasks={onOpenTasks}
                                taskBoards={taskBoards}
                                defaultBoardId={effectiveBoardId}
                              />
                            )}

                            {agentActions.length > 0 && (
                              <AgentActionsCollapsible
                                actions={agentActions}
                                onOpenAgent={(id) => navigateToTeamSection('agents', id)}
                                onUseAgentHere={handleUseAgentInChat}
                              />
                            )}

                            {workflowActions.length > 0 && (
                              <WorkflowActionsCollapsible
                                actions={workflowActions}
                                onOpenWorkflow={(id) => navigateToTeamSection('workflows', id)}
                                onRunWorkflowHere={(idOrName) => handleRunWorkflowInChat(idOrName)}
                              />
                            )}

                            {squadActions.length > 0 && (
                              <SquadActionsCollapsible
                                actions={squadActions}
                                onOpenSquad={(id) => navigateToTeamSection('squads', id)}
                                onUseSquadHere={handleUseSquadInChat}
                              />
                            )}

                            {runActions.length > 0 && (
                              <RunActionsCollapsible
                                actions={runActions}
                                onRunWorkflow={(idOrName, p) => handleRunWorkflowInChat(idOrName, p)}
                                onUseAgent={handleUseAgentInChat}
                                onUseSquad={handleUseSquadInChat}
                              />
                            )}

                            {m.proposedEdit && (
                              <DiffProposalCard
                                edit={m.proposedEdit}
                                allNotes={allNotes}
                                referenceNoteIds={extraContextNotes.map(n => n.id)}
                                onApply={() => handleApplyProposedEdit(m.id, m.proposedEdit!)}
                                onDiscard={() => handleDiscardProposedEdit(m.id)}
                                onUndo={() => handleUndoProposedEdit(m.id, m.proposedEdit!)}
                                onChangeTarget={(note) => handleChangeProposedEditTarget(m.id, note)}
                              />
                            )}
                          </>
                        )}

                      {m.isActionable && (
                        <div className="pt-2 border-t border-zinc-800/60 flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setIsSettingsOpen(true)}
                            className="px-3 py-1.5 rounded-xl bg-[var(--accent)] hover:opacity-90 text-zinc-950 font-bold text-xs transition-all shadow-sm flex items-center gap-1.5 cursor-pointer"
                          >
                            <KeyRound className="w-3.5 h-3.5" />
                            <span>Configurar Chave & Modelo</span>
                          </button>
                        </div>
                      )}

                      {/* Message Bottom Action Bar: Minimalist style */}
                      {!m.isActionable && m.text !== 'Pensando...' && (
                        <div className="pt-2 border-t border-zinc-800/40 flex items-center justify-between gap-1.5">
                          <div>
                            {onInsertSnippet && (
                              <button
                                type="button"
                                onClick={() => {
                                  onInsertSnippet(displayText)
                                  setInsertedNotice(m.id)
                                  setTimeout(() => setInsertedNotice(null), 3000)
                                }}
                                className="px-2 py-0.5 rounded text-[10px] text-zinc-400 hover:text-zinc-200 border border-zinc-800/80 hover:border-zinc-700 bg-zinc-900/40 transition-colors cursor-pointer flex items-center gap-1 shadow-xs"
                                title="Inserir todo o texto e artefatos desta resposta na nota ativa"
                              >
                                <PenLine className="w-2.5 h-2.5" />
                                <span>{insertedNotice === m.id ? '✓ Inserido!' : 'Inserir resposta na nota'}</span>
                              </button>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5">
                            {onCreateNote && (
                              <button
                                type="button"
                                onClick={() => {
                                  const headingMatch = displayText.match(/(?:^|\n)#\s+([^\n]+)/)
                                  const extractedTitle = (headingMatch ? headingMatch[1] : 'Nova Nota da IA').replace(/[\[\]]/g, '').trim()
                                  const isMind = isMindMapContent(displayText)
                                  const finalContent = isMind
                                    ? serializeMindMapDocument(parseMindMapDocument(displayText, extractedTitle))
                                    : displayText
                                  onCreateNote('Início', extractedTitle, finalContent)
                                  setToastNotice(`✨ ${isMind ? 'Mapa Mental' : 'Nota'} "${extractedTitle}" criada no cofre!`)
                                  setTimeout(() => setToastNotice(null), 4000)
                                }}
                                className="px-2 py-0.5 rounded text-[10px] text-zinc-400 hover:text-[var(--accent)] border border-zinc-800/80 hover:border-[var(--accent)]/50 bg-zinc-900/40 transition-colors cursor-pointer flex items-center gap-1 shadow-xs"
                                title="Criar nova nota no cofre com esta resposta"
                              >
                                <FilePlus className="w-2.5 h-2.5" />
                                <span>Criar como Nota</span>
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard.writeText(displayText)
                                setCopiedNotice(m.id)
                                setTimeout(() => setCopiedNotice(null), 2000)
                              }}
                              className="px-2 py-0.5 rounded text-[10px] text-zinc-400 hover:text-zinc-200 border border-zinc-800/80 hover:border-zinc-700 bg-zinc-900/40 transition-colors cursor-pointer flex items-center gap-1 shadow-xs"
                              title="Copiar texto em Markdown"
                            >
                              {copiedNotice === m.id ? <Check className="w-2.5 h-2.5 text-emerald-400" /> : <Copy className="w-2.5 h-2.5" />}
                              <span>{copiedNotice === m.id ? 'Copiado!' : 'Copiar'}</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })()
              )}
            </div>
          ))}
          <div ref={messagesEndRef} className="h-px shrink-0" />
        </div>
      )}
      </div>

      {/* 4. MODERN CHAT INPUT CARD WITH '/' (SKILLS) & '@' (NOTES) AUTOCOMPLETE */}
      <form onSubmit={handleSendMessage} className="p-2.5 border-t border-zinc-800/80 bg-[#0c0c0f] flex flex-col gap-1.5 relative">
        {/* Floating Autocomplete for '@' (Agents & Notes Context) */}
        {atSearchOpen && (filteredAtAgents.length > 0 || filteredAtNotes.length > 0) && (
          <div className="absolute bottom-full left-2.5 right-2.5 mb-2 bg-[#12131a] border border-zinc-700/80 rounded-xl p-1.5 shadow-2xl z-50 space-y-1 max-h-64 overflow-y-auto custom-chat-scrollbar animate-in fade-in zoom-in-95 duration-100">
            {filteredAtAgents.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2 py-1 text-[10px] font-mono text-cyan-400 border-b border-zinc-800 flex items-center justify-between">
                  <span>CONSULTAR AGENTE ESPECIALISTA (@)</span>
                  <span className="text-[9px] text-zinc-500">{filteredAtAgents.length} agentes</span>
                </div>
                {filteredAtAgents.map(ag => (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() => handleSelectAtAgent(ag)}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800/80 text-zinc-200 flex items-center justify-between text-xs cursor-pointer transition-colors"
                  >
                    <div className="flex items-center gap-2 truncate">
                      <AgentIcon variant={ag.icon || 'split'} size={18} className="shrink-0 rounded-xs" />
                      <div className="truncate">
                        <div className="truncate font-semibold text-zinc-100">{ag.name}</div>
                        <div className="truncate text-[10px] text-zinc-500">{ag.roleDescription}</div>
                      </div>
                    </div>
                    <span className="text-[10px] text-cyan-300 font-mono shrink-0 ml-1">
                      @{ag.name.replace(/\s+/g, '')}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {filteredAtNotes.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2 py-1 text-[10px] font-mono text-zinc-400 border-b border-zinc-800 flex items-center justify-between">
                  <span>SOMAR NOTA AO CONTEXTO (@)</span>
                  <span className="text-[9px] text-zinc-500">{filteredAtNotes.length} notas</span>
                </div>
                {filteredAtNotes.map(n => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => handleSelectAtNote(n)}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800/80 text-zinc-200 flex items-center justify-between text-xs cursor-pointer transition-colors"
                  >
                    <div className="flex items-center gap-1.5 truncate">
                      <FileText className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                      <span className="truncate font-medium">{n.title}</span>
                    </div>
                    <span className="text-[10px] text-zinc-500 font-mono shrink-0 ml-1">
                      {n.folder || 'Início'}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Floating Autocomplete for '/' (Skills / Presets) */}
        {slashSearchOpen && filteredSlashItems.length > 0 && (
          <div role="listbox" aria-label="Comandos do agente" className="absolute bottom-full left-2.5 right-2.5 mb-2 bg-[#12131a] border border-zinc-700/80 rounded-xl p-1.5 shadow-2xl z-50 space-y-0.5 max-h-56 overflow-y-auto custom-chat-scrollbar animate-in fade-in zoom-in-95 duration-100">
            <div className="px-2 py-1 text-[10px] font-mono text-zinc-400 border-b border-zinc-800 flex items-center justify-between">
              <span>SKILLS & PRESETS DISPONÍVEIS (/)</span>
              <span className="text-[9px] text-zinc-500">{filteredSlashItems.length} opções</span>
            </div>
            {filteredSlashItems.map((item, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => handleSelectSlashItem(item.prompt)}
                role="option"
                aria-selected={idx === Math.min(completionIndex, filteredSlashItems.length - 1)}
                onMouseEnter={() => setCompletionIndex(idx)}
                className={`w-full text-left px-2.5 py-1.5 rounded-lg hover:bg-zinc-800/80 text-zinc-200 flex items-center justify-between text-xs cursor-pointer transition-colors ${idx === Math.min(completionIndex, filteredSlashItems.length - 1) ? 'bg-white/[0.06]' : ''}`}
              >
                <div className="flex items-center gap-1.5 truncate">
                  <Sparkles className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                  <span className="truncate font-medium">{item.label}</span>
                </div>
                <span className="text-[9px] text-zinc-500 font-mono px-1 py-0.5 rounded bg-zinc-900 border border-zinc-800 shrink-0 ml-1">
                  {item.category}
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Project Selector (Moved from header to above chat input) */}
        {taskBoards && taskBoards.length > 0 && (
          <div ref={boardMenuRef} className="relative flex items-center justify-between pb-0.5">
            <button
              type="button"
              onClick={() => setIsBoardMenuOpen(o => !o)}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-800 hover:border-zinc-700 text-zinc-300 hover:text-zinc-100 transition-all cursor-pointer shadow-xs max-w-full"
            >
              <span className="text-[10px] text-zinc-500 font-medium shrink-0">Projeto:</span>
              <div className="flex items-center gap-1.5 truncate">
                {currentLinkedBoard ? (
                  renderDynamicIcon(currentLinkedBoard.icon, "w-3.5 h-3.5 shrink-0", { color: 'var(--accent, #c59b27)' })
                ) : (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent, #c59b27)] shrink-0" />
                )}
                <span className="truncate font-medium text-[11px] text-zinc-200">
                  {currentLinkedBoard?.name || 'Automático (Aba Ativa)'}
                </span>
              </div>
              <ChevronUp className={`w-3 h-3 text-zinc-500 shrink-0 transition-transform ${isBoardMenuOpen ? 'rotate-180' : ''}`} />
            </button>

            {/* Modal Popover for Project Selector with Project Icons like sidebar */}
            {isBoardMenuOpen && (
              <div className="absolute bottom-full left-0 mb-1.5 z-50 w-64 bg-[#12131a] border border-zinc-700/80 rounded-xl p-1.5 shadow-2xl space-y-1 animate-in fade-in zoom-in-95 duration-100">
                <div className="px-2 py-1 text-[10px] font-mono text-zinc-400 border-b border-zinc-800 flex items-center justify-between">
                  <span>SELECIONAR PROJETO</span>
                  <span className="text-[9px] text-zinc-500">{taskBoards.length} projetos</span>
                </div>
                <div className="max-h-56 overflow-y-auto space-y-0.5 custom-chat-scrollbar">
                  <button
                    type="button"
                    onClick={() => {
                      handleSetLinkedBoardId(undefined)
                      setIsBoardMenuOpen(false)
                    }}
                    className={`w-full text-left px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs transition-colors cursor-pointer ${
                      !activeConversation?.linkedBoardId
                        ? 'bg-[var(--accent)]/15 border border-[var(--accent)]/30 text-white font-medium'
                        : 'text-zinc-300 hover:bg-zinc-800/70'
                    }`}
                  >
                    <div className="flex items-center gap-2 truncate">
                      <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent, #c59b27)] shrink-0" />
                      <span className="truncate text-[11px]">Automático (Aba Ativa)</span>
                    </div>
                    {!activeConversation?.linkedBoardId && <Check className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />}
                  </button>
                  {taskBoards.map(b => {
                    const isCur = activeConversation?.linkedBoardId === b.id
                    return (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => {
                          handleSetLinkedBoardId(b.id)
                          setIsBoardMenuOpen(false)
                        }}
                        className={`w-full text-left px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs transition-colors cursor-pointer ${
                          isCur
                            ? 'bg-[var(--accent)]/15 border border-[var(--accent)]/30 text-white font-medium'
                            : 'text-zinc-300 hover:bg-zinc-800/70'
                        }`}
                      >
                        <div className="flex items-center gap-2 truncate">
                          {renderDynamicIcon(b.icon, "w-3.5 h-3.5 shrink-0", { color: 'var(--accent, #c59b27)' })}
                          <span className="truncate text-[11px]">{b.name}</span>
                        </div>
                        {isCur && <Check className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Input Box Card */}
        <div className="bg-[#141418] border border-zinc-800 focus-within:border-zinc-600 rounded-2xl p-2 transition-all shadow-inner flex flex-col gap-2">
          {/* Audio Recording Live Banner */}
          {isRecording ? (
            <div className="flex items-center justify-between px-2 py-1.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-300 text-xs animate-pulse">
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping" />
                <span className="font-semibold">Gravando áudio multimodal ({recordingSeconds}s)...</span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleCancelAudioRecording}
                  className="px-2 py-0.5 text-[10px] text-zinc-400 hover:text-zinc-200 rounded cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={handleStopAudioRecording}
                  className="px-2.5 py-1 bg-rose-600 hover:bg-rose-500 text-white font-bold rounded-lg text-[10px] flex items-center gap-1 cursor-pointer shadow-sm"
                  title="Finalizar e enviar áudio direto ao modelo"
                >
                  <Square className="w-3 h-3 fill-current" />
                  <span>Enviar</span>
                </button>
              </div>
            </div>
          ) : (
            <textarea
              ref={inputRef}
              rows={2}
              aria-label="Mensagem para o agente"
              value={input}
              onChange={handleInputChange}
              placeholder="Pergunte ao Assistente (digite '/' para skills ou '@' para somar notas)..."
              className="agent-message-input w-full bg-transparent px-1 text-xs text-zinc-100 placeholder-zinc-500 focus:outline-none"
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return
                const options = slashSearchOpen ? filteredSlashItems : atSearchOpen ? filteredAtNotes : []
                if ((slashSearchOpen || atSearchOpen) && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) {
                  if (event.key === 'Escape') { event.preventDefault(); setSlashSearchOpen(false); setAtSearchOpen(false); return }
                  if (event.key === 'Enter' || (options.length && ['ArrowDown', 'ArrowUp', 'Tab'].includes(event.key))) {
                    event.preventDefault()
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setCompletionIndex(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
                    else if (options.length) {
                      const index = Math.min(completionIndex, options.length - 1)
                      if (slashSearchOpen) handleSelectSlashItem(filteredSlashItems[index].prompt)
                      else handleSelectAtNote(filteredAtNotes[index])
                    }
                    return
                  }
                }
                if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); handleSendMessage(event) }
              }}
            />
          )}

          {/* Context Control Bar: Note Context + Extra Notes (@) + Folder Context (Hierarchical) */}
          <div className="flex items-center justify-between pt-1 border-t border-zinc-800/40 gap-1.5 flex-wrap">
            <div className="flex items-center gap-1.5 flex-wrap">
              {/* Primary Active Note Context Pill */}
              <div
                className={`ai-context-pill flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full border transition-all ${
                  isNoteContextActive
                    ? 'bg-zinc-900 border-[var(--accent)]/40 text-zinc-200'
                    : 'bg-zinc-950/60 border-zinc-800 text-zinc-500 line-through opacity-60'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setIsNoteContextActive(a => !a)}
                  className="flex items-center gap-1 cursor-pointer truncate max-w-[130px]"
                  title={isNoteContextActive ? 'Nota ativa no contexto (clique para alternar)' : 'Nota inativa no contexto (clique para ativar)'}
                >
                  <span className={`font-bold ${isNoteContextActive ? 'text-[var(--accent)]' : 'text-zinc-500'}`}>@</span>
                  <span className="truncate">{effectiveNote.title}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsNoteContextActive(a => !a)}
                  className="text-zinc-500 hover:text-zinc-300 ml-0.5 cursor-pointer"
                  title={isNoteContextActive ? 'Desativar nota do contexto' : 'Ativar nota no contexto'}
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </div>

              {/* Extra Tagged Context Notes (@) */}
              {extraContextNotes.map(en => (
                <div
                  key={en.id}
                  className="ai-extra-note-pill flex items-center gap-1 text-[10px] bg-purple-500/15 border border-purple-500/30 text-purple-200 px-2 py-0.5 rounded-full max-w-[140px] truncate shadow-sm"
                >
                  <span className="font-bold text-purple-400">@</span>
                  <span className="truncate">{en.title}</span>
                  <button
                    type="button"
                    onClick={() => setExtraContextNotes(prev => prev.filter(n => n.id !== en.id))}
                    className="text-purple-400/80 hover:text-purple-100 ml-0.5 cursor-pointer"
                    title="Remover do contexto"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              ))}

              {/* Hierarchical Folder Context Picker */}
              <div ref={folderPickerRef} className="relative">
                {selectedFolderContext ? (
                  <div className="ai-folder-active-pill flex items-center gap-1 text-[10px] bg-amber-500/10 border border-amber-500/30 text-amber-200 px-2 py-0.5 rounded-full max-w-[170px] truncate shadow-sm">
                    <Folder className="w-3 h-3 text-amber-400 shrink-0" />
                    <button
                      type="button"
                      onClick={() => setIsFolderPickerOpen(o => !o)}
                      className="truncate cursor-pointer hover:underline"
                      title={`Pasta "${selectedFolderContext}" ativa como contexto. Clique para trocar.`}
                    >
                      {selectedFolderContext}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedFolderContext(null)}
                      className="text-amber-400/80 hover:text-amber-200 ml-0.5 cursor-pointer"
                      title="Remover pasta do contexto"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setIsFolderPickerOpen(o => !o)}
                    className="ai-folder-context-btn flex items-center gap-1 text-[10px] text-zinc-400 hover:text-zinc-200 bg-zinc-900/70 hover:bg-zinc-800/90 border border-dashed border-zinc-700/80 hover:border-zinc-500 px-2 py-0.5 rounded-full transition-all cursor-pointer"
                    title="Adicionar uma pasta inteira do cofre com hierarquia como contexto para a IA"
                  >
                    <FolderPlus className="w-3 h-3 text-zinc-400" />
                    <span>+ Pasta</span>
                  </button>
                )}

                {/* Hierarchical Folder Selection Popover with Subfolder Tree */}
                {isFolderPickerOpen && (
                  <FolderTreePicker
                      anchorRef={folderPickerRef}
                      popupRef={folderPopupRef}
                      folders={folderList}
                      selectedFolder={selectedFolderContext}
                      currentNoteFolder={effectiveNote.folder}
                      onSelectFolder={(f) => {
                        inputRef.current?.focus()
                        setSelectedFolderContext(f)
                        setIsFolderPickerOpen(false)
                      }}
                      onClose={() => setIsFolderPickerOpen(false)}
                    />
                )}
              </div>
            </div>

            {/* Input Action Group: Multimodal Audio Button & Send Button */}
            <div className="flex items-center gap-1.5 ml-auto">
              {/* Multimodal Audio Recording Button */}
              {isMultimodalActive && !isRecording && (
                <button
                  type="button"
                  onClick={handleStartAudioRecording}
                  disabled={isGenerating}
                  className="p-1.5 text-zinc-400 hover:text-rose-400 hover:bg-zinc-800/60 rounded-full transition-colors cursor-pointer"
                  title="Gravar áudio direto para o modelo multimodal (sem transcrição)"
                >
                  <Mic className="w-3.5 h-3.5" />
                </button>
              )}

              {/* Send Message Button */}
              <button
                type="submit"
                disabled={!input.trim() || isGenerating}
                className="w-6 h-6 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-30 text-zinc-950 font-bold flex items-center justify-center transition-all cursor-pointer shadow-md shadow-black/40 shrink-0"
                title="Enviar mensagem para o Agente"
              >
                <ArrowUp className="w-3.5 h-3.5 stroke-[2.5]" />
              </button>
            </div>
          </div>
        </div>
      </form>

      {/* Unified AI Settings Modal with Left Sidebar (Modelos, Especialidades, Skills) */}
      <AiSettingsModal
        isOpen={isSettingsOpen}
        onClose={() => {
          setIsSettingsOpen(false)
          try {
            setAutoApplyEdits(localStorage.getItem('pyrite_ai_auto_apply_edits') === 'true')
          } catch {}
        }}
        onConfigSaved={refreshAiConfig}
      />

      {/* Vertical Resizable Drag Handle - Completely invisible when idle */}
      <div
        onMouseDown={handleMouseDown}
        onDoubleClick={() => {
          setPanelWidth(380)
          try {
            localStorage.setItem('pyrite_ai_width', '380')
          } catch {}
        }}
        className={`absolute top-0 right-0 w-2 h-full cursor-col-resize select-none z-30 transition-colors ${
          isDragging ? 'bg-[var(--accent)]/80' : 'hover:bg-[var(--accent)]/30'
        }`}
        title="Arraste para redimensionar a largura do chat (duplo clique para restaurar)"
      >
        {isDragging && <div className="w-[1px] h-full bg-[var(--accent)] mx-auto" />}
      </div>
    </div>
  )
}
