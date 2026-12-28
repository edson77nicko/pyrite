import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import type { MultiAgentStoreState } from '../src/types/agents'

const queues = new Map<string, Promise<unknown>>()

export function computeContentHash(content: string): string {
  const text = content || ''
  let h1 = 0xdeadbeef ^ text.length
  let h2 = 0x41c6ce57 ^ text.length
  for (let i = 0, ch; i < text.length; i++) {
    ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
}

/**
 * Confinamento rigoroso no Windows/macOS/Linux (P0):
 * Rejeita `..`, caminhos fora do cofre, links simbólicos/junctions apontando para fora do cofre.
 */
export function resolveConfinedPath(vaultPath: string, candidatePath: string): string {
  if (!vaultPath || !path.isAbsolute(vaultPath)) {
    throw new Error('Cofre não autorizado ou caminho inválido.')
  }
  const root = fsSync.realpathSync(vaultPath)
  const resolved = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(root, candidatePath.replace(/\//g, path.sep))

  const relative = path.relative(root, resolved)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Acesso negado: caminho fora do cofre autorizado.')
  }

  let ancestor = resolved
  while (!fsSync.existsSync(ancestor)) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }

  const realAncestor = fsSync.realpathSync(ancestor)
  const realRelative = path.relative(root, realAncestor)
  if (realRelative === '..' || realRelative.startsWith('..' + path.sep) || path.isAbsolute(realRelative)) {
    throw new Error('Acesso negado: link simbólico ou junction aponta para fora do cofre.')
  }

  return resolved
}

async function getAgentsStoreLocation(vaultPath: string, create: boolean): Promise<string> {
  if (!path.isAbsolute(vaultPath)) throw new Error('Cofre inválido.')
  const root = await fs.realpath(vaultPath)
  const pyriteDir = path.join(root, '.pyrite')
  if (create) {
    await fs.mkdir(pyriteDir, { recursive: true })
  }
  if (fsSync.existsSync(pyriteDir)) {
    const realDir = await fs.realpath(pyriteDir)
    if (path.dirname(realDir) !== root) {
      throw new Error('A pasta .pyrite deve residir estritamente dentro do cofre.')
    }
  }
  return path.join(pyriteDir, 'multiagents.json')
}

const DEMO_AUTOMATION_IDS = new Set([
  'auto-briefing-proposal',
  'auto-friday-review',
  'auto-meeting-notes'
])

export async function readMultiAgentStore(vaultPath: string): Promise<MultiAgentStoreState | null> {
  try {
    const file = await getAgentsStoreLocation(vaultPath, false)
    const stat = await fs.lstat(file)
    if (!stat.isFile()) return null
    const raw = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(raw) as MultiAgentStoreState
    const { state, changed } = reconcileInterruptedRunsOnBoot(parsed)
    if (changed) {
      writeMultiAgentStore(vaultPath, state).catch(() => {})
    }
    return state
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/**
 * Reconciliação de inicialização inspirada no BootRecovery do OpenBot:
 * - Execuções deixadas em `running` passam para `interrupted`.
 * - Desativa uma única vez rotinas demo legadas que vinham com `active: true` por padrão
 *   e limpa aprovações pendentes fantasmas/órfãs dessas rotinas ou de fluxos removidos.
 */
function reconcileInterruptedRunsOnBoot(state: MultiAgentStoreState): { state: MultiAgentStoreState; changed: boolean } {
  if (!state || !Array.isArray(state.runs)) return { state, changed: false }
  let changed = false

  const needsDemoCleanup = !state.sanitizedDemoAutomationsV1
  const automations = Array.isArray(state.automations)
    ? state.automations.map(auto => {
        if (needsDemoCleanup && DEMO_AUTOMATION_IDS.has(auto.id) && auto.active) {
          changed = true
          return { ...auto, active: false, updatedAt: Date.now() }
        }
        return auto
      })
    : state.automations

  const workflowIds = new Set((state.workflows || []).map(w => w.id))

  const runs = state.runs.map(run => {
    if (run.status === 'running') {
      changed = true
      return {
        ...run,
        status: 'interrupted' as const,
        error: 'O Pyrite foi reiniciado antes que esta execução atingisse um estado final confirmado.',
        updatedAt: Date.now()
      }
    }

    const isPendingApproval = run.status === 'waiting_approval' || Boolean(run.workflowId && run.pausedAtWorkflowNodeId)
    if (isPendingApproval) {
      const isFromLegacyDemoRoutine =
        needsDemoCleanup &&
        Boolean(
          (run.routineId && DEMO_AUTOMATION_IDS.has(run.routineId)) ||
          (!run.workflowId && !run.pausedAtWorkflowNodeId && run.agentId === 'agent-team-coordinator')
        )
      const isOrphanedWorkflow = Boolean(run.workflowId && !workflowIds.has(run.workflowId))
      const hasNoPendingWork = !run.workflowId && !run.pausedAtWorkflowNodeId && !(run.changeSet?.operations?.length)

      if (isFromLegacyDemoRoutine || isOrphanedWorkflow || hasNoPendingWork) {
        changed = true
        return {
          ...run,
          status: 'interrupted' as const,
          pausedAtWorkflowNodeId: undefined,
          error: 'Execução residual limpa automaticamente (sem fluxo ativo correspondente).',
          updatedAt: Date.now()
        }
      }
    }

    return run
  })

  const mailboxQueue = (state.mailboxQueue || []).map(item => {
    if (item.status === 'running') {
      changed = true
      return {
        ...item,
        status: 'interrupted' as const,
        updatedAt: Date.now()
      }
    }
    return item
  })

  if (needsDemoCleanup) {
    changed = true
  }

  return {
    state: changed
      ? { ...state, runs, automations, mailboxQueue, sanitizedDemoAutomationsV1: true }
      : state,
    changed
  }
}

export async function writeMultiAgentStore(
  vaultPath: string,
  state: MultiAgentStoreState
): Promise<{ success: boolean; revisionHash: string; updatedAt: number }> {
  const key = path.resolve(vaultPath).toLowerCase()
  let revisionHash = ''
  let updatedAt = Date.now()

  const operation = (queues.get(key) || Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const file = await getAgentsStoreLocation(vaultPath, true)
      const serialized = JSON.stringify(state, null, 2)
      revisionHash = computeContentHash(serialized)
      updatedAt = Date.now()
      const tempFile = `${file}.${Date.now()}.tmp`
      await fs.writeFile(tempFile, serialized, 'utf8')
      await fs.rename(tempFile, file)
    })

  queues.set(key, operation)
  try {
    await operation
    return { success: true, revisionHash, updatedAt }
  } finally {
    if (queues.get(key) === operation) {
      queues.delete(key)
    }
  }
}
