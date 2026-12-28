const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const fsSync = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function loadTs(file, deps = {}) {
  const source = fsSync.readFileSync(file, 'utf8')
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', code)(
    name => deps[name] || require(name),
    mod,
    mod.exports
  )
  return mod.exports
}

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    clear: () => map.clear(),
    _map: map
  }
}

async function main() {
  const vaultDataStorage = loadTs('electron/vaultDataStorage.ts')
  const fixture = await fs.mkdtemp(path.join(process.cwd(), '.vault-data-test-'))

  try {
    const vaultA = path.join(fixture, 'Cofre-A')
    const vaultB = path.join(fixture, 'Cofre-B')
    const vaultAMoved = path.join(fixture, 'OutroLugar', 'Cofre-A-Movido')
    await fs.mkdir(vaultA, { recursive: true })
    await fs.mkdir(vaultB, { recursive: true })

    // 1. Direct disk storage: empty reads, ordered writes, isolation, and bucket validation
    assert.equal(await vaultDataStorage.readVaultData(vaultA, 'tasks'), null)
    await assert.rejects(() => vaultDataStorage.readVaultData(vaultA, 'invalid-bucket'))

    await Promise.all([
      vaultDataStorage.writeVaultData(vaultA, 'tasks', { version: 1, tasks: [{ id: 't1', title: 'Old' }], settings: {} }),
      vaultDataStorage.writeVaultData(vaultA, 'tasks', { version: 1, tasks: [{ id: 't2', title: 'Latest' }], settings: {} })
    ])
    const readBack = await vaultDataStorage.readVaultData(vaultA, 'tasks')
    assert.equal(readBack.tasks[0].title, 'Latest')
    assert.equal(await vaultDataStorage.readVaultData(vaultB, 'tasks'), null)

    // 2. Renderer storage modules with mocked Electron IPC + localStorage
    const ls = createMemoryStorage()
    const events = []
    global.localStorage = ls
    global.CustomEvent = class CustomEvent {
      constructor(type, init) {
        this.type = type
        this.detail = init?.detail
      }
    }
    global.window = {
      dispatchEvent: evt => events.push(evt),
      electronAPI: {
        isElectron: true,
        readVaultData: (vp, bucket) => vaultDataStorage.readVaultData(vp, bucket),
        writeVaultData: (vp, bucket, data) => vaultDataStorage.writeVaultData(vp, bucket, data)
      }
    }

    const taskStorage = loadTs('src/utils/taskStorage.ts')
    const commentsStorage = loadTs('src/utils/commentsStorage.ts')
    const historyStorage = loadTs('src/utils/versionHistoryStorage.ts')
    const vaultMetaStorage = loadTs('src/utils/vaultMetaStorage.ts')

    // Clear vaultA tasks file so we test legacy migration + fresh creation
    await fs.rm(path.join(vaultA, '.pyrite', 'tasks.json'), { force: true })

    // Seed legacy localStorage ONLY for vaultA (plus legacy board labels, comment, history, skill)
    ls.setItem(`pyrite_vault_tasks_${vaultA}`, JSON.stringify([
      { id: 'task_a1', title: 'Tarefa do Cofre A', completed: false, statusId: 'inbox', priority: 'high', tags: ['cliente'], boardId: 'default', createdAt: 1, updatedAt: 1 }
    ]))
    ls.setItem(`pyrite_vault_task_settings_${vaultA}`, JSON.stringify({
      ...taskStorage.DEFAULT_TASK_SETTINGS,
      boards: [
        { id: 'default', name: 'Geral', icon: 'CheckCircle2', createdAt: 1 },
        { id: 'board_comercial', name: 'Comercial', icon: 'Briefcase', createdAt: 2 }
      ]
    }))
    ls.setItem('pyrite_task_board_labels_default', JSON.stringify(['urgente-a']))
    ls.setItem('pyrite_note_comments_note_det_1', JSON.stringify([
      { id: 'c1', noteId: 'note_det_1', blockIndex: 0, blockSnippet: 'Oi', author: 'Edson', text: 'Comentário A', createdAt: 1, resolved: false }
    ]))
    ls.setItem('pyrite_note_history_v1_note_det_1', JSON.stringify([
      { id: 'v1', noteId: 'note_det_1', noteTitle: 'Nota 1', content: 'v1', createdAt: 1, source: 'manual', charCount: 2, wordCount: 1 }
    ]))
    ls.setItem('pyrite_agent_custom_skills_v1', JSON.stringify([
      { id: 'sk1', name: 'Skill Comercial', enabled: true, files: [] }
    ]))

    // Hydrate Vault A -> should migrate everything to <vaultA>/.pyrite/*.json
    const hydratedA = await taskStorage.hydrateTasksForVault(vaultA)
    assert.equal(hydratedA.tasks.length, 1)
    assert.equal(hydratedA.tasks[0].title, 'Tarefa do Cofre A')
    assert.equal(hydratedA.settings.boards.length, 2)
    assert.deepEqual(hydratedA.settings.boardLabels.default, ['urgente-a'])

    await commentsStorage.hydrateCommentsForVault(vaultA, ['note_det_1'])
    await historyStorage.hydrateVersionHistoryForVault(vaultA, ['note_det_1'])
    await vaultMetaStorage.hydrateVaultMetaForVault(vaultA, ['note_det_1'])

    // Add a new task, comment, version, and favorite on Vault A
    taskStorage.saveTasks([
      ...hydratedA.tasks,
      { id: 'task_a2', title: 'Segunda Tarefa A', completed: true, statusId: 'completed', priority: 'low', tags: [], boardId: 'board_comercial', createdAt: 2, updatedAt: 2 }
    ], vaultA)
    commentsStorage.addNoteComment('note_det_1', { blockIndex: 1, blockSnippet: 'Linha 2', text: 'Novo comentário A' })
    historyStorage.saveNoteVersion({ id: 'note_det_1', title: 'Nota 1', content: 'conteudo v2' }, 'manual', 'v2')
    vaultMetaStorage.saveVaultFavorites(vaultA, ['note_det_1', 'note_det_2'])

    // Wait a tick for fire-and-forget async disk writes to flush
    await new Promise(r => setTimeout(r, 80))

    // Verify files exist physically inside <vaultA>/.pyrite/
    for (const file of ['tasks.json', 'comments.json', 'history.json', 'vault-meta.json']) {
      assert.ok(fsSync.existsSync(path.join(vaultA, '.pyrite', file)), `Esperado .pyrite/${file} em Vault A`)
    }

    // 3. Switch to Vault B -> must be completely isolated (ZERO bleed from Vault A!)
    const hydratedB = await taskStorage.hydrateTasksForVault(vaultB)
    assert.equal(hydratedB.tasks.length, 0, 'Vault B não pode herdar tarefas do Vault A')
    assert.equal(hydratedB.settings.boards.length, 1, 'Vault B deve iniciar apenas com o board padrão')
    assert.equal(hydratedB.settings.boardLabels, undefined, 'Vault B não pode herdar rótulos do Vault A')

    await commentsStorage.hydrateCommentsForVault(vaultB, ['note_det_1'])
    // Note: vaultB has no .pyrite/comments.json, and even if localStorage still had old key, let's check after clean localStorage
    ls.clear()
    await commentsStorage.hydrateCommentsForVault(vaultB, ['note_det_1'])
    assert.equal(commentsStorage.getNoteComments('note_det_1').length, 0, 'Vault B não pode ver comentários do Vault A')
    await historyStorage.hydrateVersionHistoryForVault(vaultB, ['note_det_1'])
    assert.equal(historyStorage.getNoteVersions('note_det_1').length, 0, 'Vault B não pode ver histórico do Vault A')
    const metaB = await vaultMetaStorage.hydrateVaultMetaForVault(vaultB)
    assert.deepEqual(metaB.favorites, [], 'Vault B não pode herdar favoritos do Vault A')

    // 4. Move Vault A to a totally different path AND wipe localStorage (simulating another PC / moved folder)
    await fs.mkdir(path.dirname(vaultAMoved), { recursive: true })
    await fs.cp(vaultA, vaultAMoved, { recursive: true })
    await fs.rm(vaultA, { recursive: true, force: true })
    ls.clear()

    // Also save AI chats directly to verify portability
    await vaultDataStorage.writeVaultData(vaultAMoved, 'ai-chats', {
      version: 1,
      activeConversationId: 'conv_42',
      conversations: [{ id: 'conv_42', title: 'Chat Portátil', messages: [{ id: 'm1', sender: 'user', text: 'Oi' }] }],
      updatedAt: Date.now()
    })

    // Re-hydrate from the NEW moved path with completely empty localStorage!
    const movedTasks = await taskStorage.hydrateTasksForVault(vaultAMoved)
    assert.equal(movedTasks.tasks.length, 2, 'Todas as tarefas devem viajar com a pasta do cofre')
    assert.equal(movedTasks.tasks[1].title, 'Segunda Tarefa A')
    assert.equal(movedTasks.settings.boards.length, 2, 'Todos os quadros/boards devem viajar com o cofre')
    assert.deepEqual(movedTasks.settings.boardLabels.default, ['urgente-a'], 'Rótulos dos quadros devem viajar com o cofre')

    await commentsStorage.hydrateCommentsForVault(vaultAMoved, ['note_det_1'])
    assert.equal(commentsStorage.getNoteComments('note_det_1').length, 2, 'Comentários devem viajar com o cofre')

    await historyStorage.hydrateVersionHistoryForVault(vaultAMoved, ['note_det_1'])
    assert.equal(historyStorage.getNoteVersions('note_det_1').length, 2, 'Histórico de versões deve viajar com o cofre')

    const movedMeta = await vaultMetaStorage.hydrateVaultMetaForVault(vaultAMoved)
    assert.deepEqual(movedMeta.favorites, ['note_det_1', 'note_det_2'], 'Favoritos devem viajar com o cofre')
    assert.equal(movedMeta.customSkills.length, 1, 'Skills customizadas devem viajar com o cofre')
    assert.equal(movedMeta.customSkills[0].name, 'Skill Comercial')

    const movedChats = await vaultDataStorage.readVaultData(vaultAMoved, 'ai-chats')
    assert.equal(movedChats.activeConversationId, 'conv_42')
    assert.equal(movedChats.conversations[0].title, 'Chat Portátil')

    // 5. Boot reconciliation cleans legacy demo automations and ghost waiting_approval runs while keeping real workflow approvals
    const agentStorage = loadTs('electron/agentStorage.ts')
    await agentStorage.writeMultiAgentStore(vaultAMoved, {
      version: 3,
      agents: [],
      agentHistoryVersions: [],
      workflows: [{ id: 'wf-real', name: 'Fluxo Real', nodes: [{ id: 'n-app', kind: 'approval' }], edges: [] }],
      projects: [],
      artifacts: [],
      mailboxQueue: [],
      automations: [
        { id: 'auto-friday-review', active: true, name: 'Revisão Semanal' },
        { id: 'auto-user-custom', active: true, name: 'Rotina do Usuário' }
      ],
      runs: [
        { id: 'run-ghost', agentId: 'agent-team-coordinator', agentName: 'Coordenador de Projetos & Equipe', routineId: 'auto-friday-review', status: 'waiting_approval' },
        { id: 'run-orphan', workflowId: 'wf-deleted', pausedAtWorkflowNodeId: 'n-1', status: 'waiting_approval' },
        { id: 'run-real', workflowId: 'wf-real', pausedAtWorkflowNodeId: 'n-app', status: 'waiting_approval' }
      ]
    })
    const reconciled = await agentStorage.readMultiAgentStore(vaultAMoved)
    assert.equal(reconciled.sanitizedDemoAutomationsV1, true)
    assert.equal(reconciled.automations.find(a => a.id === 'auto-friday-review').active, false, 'Rotina demo legada deve ser desativada')
    assert.equal(reconciled.automations.find(a => a.id === 'auto-user-custom').active, true, 'Rotina criada pelo usuário deve permanecer ativa')
    assert.equal(reconciled.runs.find(r => r.id === 'run-ghost').status, 'interrupted', 'Vestígio de rotina demo deve ser limpo')
    assert.equal(reconciled.runs.find(r => r.id === 'run-orphan').status, 'interrupted', 'Execução órfã sem fluxo deve ser limpa')
    assert.equal(reconciled.runs.find(r => r.id === 'run-real').status, 'waiting_approval', 'Aprovação real de fluxo ativo deve ser preservada')

    console.log('PASS: vault-local disk storage, legacy migration, strict vault isolation, move/copy portability, and ghost approval cleanup verified')
  } finally {
    assert.equal(path.dirname(fixture), process.cwd())
    await fs.rm(fixture, { recursive: true, force: true })
  }
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})
