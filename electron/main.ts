import { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, protocol, net } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { autoUpdater } from 'electron-updater'
import { createVaultLibrary } from './vaultLibrary'
import { readCanvas, writeCanvas } from './canvasStorage'
import { readMultiAgentStore, writeMultiAgentStore, resolveConfinedPath, computeContentHash } from './agentStorage'
import { readVaultData, writeVaultData, type VaultDataBucket } from './vaultDataStorage'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// The built directory structure
//
// ├─┬ dist-electron
// │ ├── main.js
// │ └── preload.mjs
// ├─┬ dist
// │ └── index.html

process.env.APP_ROOT = path.join(__dirname, '..')

export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron')
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist')

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, 'public')
  : RENDERER_DIST

let win: BrowserWindow | null = null

// Register custom protocol before app is ready to securely serve vault assets (e.g., images in .pyrite/assets)
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'pyrite-asset',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      bypassCSP: true,
    },
  },
])

function createWindow() {
  const isMac = process.platform === 'darwin'

  win = new BrowserWindow({
    title: 'Pyrite',
    width: 1300,
    height: 820,
    minWidth: 920,
    minHeight: 620,
    frame: false, // Frameless window with custom Obsidian-like header
    titleBarStyle: isMac ? 'hiddenInset' : undefined,
    trafficLightPosition: isMac ? { x: 12, y: 10 } : undefined,
    backgroundColor: '#121214',
    icon: path.join(process.env.VITE_PUBLIC || '', isMac ? 'icon.png' : 'icon.ico'),
    webPreferences: {
      preload: fs.existsSync(path.join(__dirname, 'preload.cjs'))
        ? path.join(__dirname, 'preload.cjs')
        : path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })

  // Window control event forwarders
  win.on('maximize', () => win?.webContents.send('window:maximizedChange', true))
  win.on('unmaximize', () => win?.webContents.send('window:maximizedChange', false))

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL)
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'))
  }

  // Setup auto-updater listeners and check
  setupAutoUpdater()
}

// Quit when all windows are closed, except on macOS.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
    win = null
  }
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

// IPC: Window Titlebar Controls
ipcMain.handle('window:minimize', () => {
  win?.minimize()
})

ipcMain.handle('window:maximize', () => {
  if (win?.isMaximized()) {
    win.unmaximize()
  } else {
    win?.maximize()
  }
  return win?.isMaximized() || false
})

ipcMain.handle('window:close', () => {
  win?.close()
})

ipcMain.handle('window:isMaximized', () => {
  return win?.isMaximized() || false
})

ipcMain.handle('window:fullscreen', () => {
  if (!win) return false
  const next = !win.isFullScreen()
  win.setFullScreen(next)
  return next
})

ipcMain.handle('window:isFullscreen', () => {
  return win?.isFullScreen() || false
})

// IPC: Local Vault & File System (Phase 2)
// Registro de cofres autorizados na sessão para impedir gravação/exclusão fora do cofre autorizado (P0)
const authorizedVaults = new Set<string>()
let authorizedVaultsHydrated = false

function getAuthorizedVaultsFilePath(): string {
  return path.join(app.getPath('userData'), 'authorized-vaults.json')
}

function persistAuthorizedVaults() {
  try {
    const filePath = getAuthorizedVaultsFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const temp = `${filePath}.tmp`
    fs.writeFileSync(temp, JSON.stringify({ vaults: Array.from(authorizedVaults) }, null, 2), 'utf-8')
    fs.renameSync(temp, filePath)
  } catch {
    // Ignore persistence errors
  }
}

function registerAuthorizedVault(vaultPath?: string | null, persist = true) {
  if (!vaultPath || !path.isAbsolute(vaultPath)) return
  let normalized: string
  try {
    const resolved = fs.existsSync(vaultPath) ? fs.realpathSync(vaultPath) : path.resolve(vaultPath)
    normalized = resolved.toLowerCase()
  } catch {
    normalized = path.resolve(vaultPath).toLowerCase()
  }
  const hadBefore = authorizedVaults.has(normalized)
  authorizedVaults.add(normalized)
  if (persist && !hadBefore) {
    persistAuthorizedVaults()
  }
}

function getLocalDefaultVaultsRoot(): string {
  // Usa a pasta pessoal (home) em vez de Documents para evitar que o OneDrive
  // redirecione novos cofres para dentro de OneDrive\Documentos no Windows.
  return path.join(app.getPath('home'), 'Pyrite', 'Cofres')
}

function hydrateKnownAuthorizedVaults() {
  try {
    // 1. Cofres previamente autorizados pelo usuário nesta máquina
    const persistedPath = getAuthorizedVaultsFilePath()
    if (fs.existsSync(persistedPath)) {
      const parsed = JSON.parse(fs.readFileSync(persistedPath, 'utf-8'))
      if (Array.isArray(parsed?.vaults)) {
        for (const v of parsed.vaults) {
          if (typeof v === 'string' && path.isAbsolute(v) && fs.existsSync(v)) {
            registerAuthorizedVault(v, false)
          }
        }
      }
    }

    const localDefaultRoot = getLocalDefaultVaultsRoot()
    const localDefaultVault = path.join(localDefaultRoot, 'Pyrite Vault')
    if (fs.existsSync(localDefaultVault)) registerAuthorizedVault(localDefaultVault, false)

    // Compatibilidade com cofres legados já existentes em Documentos (ex.: OneDrive)
    const docs = app.getPath('documents')
    const legacyDefaultVault = path.join(docs, 'Pyrite Vault')
    if (fs.existsSync(legacyDefaultVault)) registerAuthorizedVault(legacyDefaultVault, false)

    // 2. Pasta raiz configurada na biblioteca de cofres
    const librarySettingsPath = path.join(app.getPath('userData'), 'vault-library.json')
    if (fs.existsSync(librarySettingsPath)) {
      const libCfg = JSON.parse(fs.readFileSync(librarySettingsPath, 'utf-8'))
      if (typeof libCfg?.rootPath === 'string' && fs.existsSync(libCfg.rootPath)) {
        const entries = fs.readdirSync(libCfg.rootPath, { withFileTypes: true })
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            registerAuthorizedVault(path.join(libCfg.rootPath, entry.name), false)
          }
        }
      }
    }

    const appData = process.env.APPDATA || path.join(app.getPath('home'), 'AppData', 'Roaming')
    const obsidianConfigPath = path.join(appData, 'obsidian', 'obsidian.json')
    if (fs.existsSync(obsidianConfigPath)) {
      const config = JSON.parse(fs.readFileSync(obsidianConfigPath, 'utf-8'))
      if (config.vaults && typeof config.vaults === 'object') {
        for (const v of Object.values<any>(config.vaults)) {
          if (v?.path && fs.existsSync(v.path)) registerAuthorizedVault(v.path, false)
        }
      }
    }
    authorizedVaultsHydrated = true
  } catch {
    // Ignore errors during hydration
  }
}

function assertAuthorizedVault(vaultPath?: string | null): string {
  if (!vaultPath || !path.isAbsolute(vaultPath)) {
    throw new Error('Cofre não informado ou inválido.')
  }
  const realOrResolved = (fs.existsSync(vaultPath) ? fs.realpathSync(vaultPath) : path.resolve(vaultPath)).toLowerCase()
  if (!authorizedVaults.has(realOrResolved)) {
    hydrateKnownAuthorizedVaults()
    const docs = app.getPath('documents')
    const localDefaultRoot = getLocalDefaultVaultsRoot()
    const legacyDefaultVault = path.resolve(path.join(docs, 'Pyrite Vault')).toLowerCase()
    const managedRoots = [
      path.resolve(localDefaultRoot).toLowerCase(),
      path.resolve(path.join(docs, 'Pyrite', 'Cofres')).toLowerCase(),
      path.resolve(path.join(docs, 'Pyrita', 'Cofres')).toLowerCase()
    ]
    const isDirectChildOfManagedRoot = managedRoots.some(root => path.dirname(realOrResolved) === root)
    if (realOrResolved === legacyDefaultVault || isDirectChildOfManagedRoot) {
      authorizedVaults.add(realOrResolved)
    } else if (!authorizedVaults.has(realOrResolved)) {
      throw new Error('Cofre não autorizado nesta sessão.')
    }
  }
  return vaultPath
}

ipcMain.handle('vault:getDefaultPath', () => {
  const defaultPath = path.join(getLocalDefaultVaultsRoot(), 'Pyrite Vault')
  if (!fs.existsSync(defaultPath)) {
    fs.mkdirSync(defaultPath, { recursive: true })
  }
  registerAuthorizedVault(defaultPath)
  return defaultPath
})

ipcMain.handle('vault:selectFolder', async () => {
  if (!win) return null
  const result = await dialog.showOpenDialog(win, {
    title: 'Selecionar Pasta do Cofre (Vault)',
    properties: ['openDirectory', 'createDirectory'],
  })
  if (result.canceled || result.filePaths.length === 0) {
    return null
  }
  registerAuthorizedVault(result.filePaths[0])
  return result.filePaths[0]
})

ipcMain.handle('vault:revealInExplorer', (_event, fullPath: string) => {
  if (fullPath && path.isAbsolute(fullPath) && fs.existsSync(fullPath)) {
    shell.showItemInFolder(fullPath)
  }
})

ipcMain.handle('vault:openInExplorer', (_event, folderPath: string) => {
  if (folderPath && path.isAbsolute(folderPath) && fs.existsSync(folderPath)) {
    shell.openPath(folderPath)
  }
})

ipcMain.handle('agents:readStore', (_event, vaultPath: string) => {
  return readMultiAgentStore(assertAuthorizedVault(vaultPath))
})
ipcMain.handle('agents:writeStore', async (_event, vaultPath: string, state) => {
  try {
    return await writeMultiAgentStore(assertAuthorizedVault(vaultPath), state)
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

ipcMain.handle('canvas:read', (_event, vaultPath: string) => readCanvas(vaultPath))
ipcMain.handle('canvas:write', async (_event, vaultPath: string, document) => {
  try { await writeCanvas(vaultPath, document); return { success: true } }
  catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) } }
})

ipcMain.handle('vaultData:read', (_event, vaultPath: string, bucket: VaultDataBucket) => {
  return readVaultData(assertAuthorizedVault(vaultPath), bucket)
})
ipcMain.handle('vaultData:write', async (_event, vaultPath: string, bucket: VaultDataBucket, data: unknown) => {
  try {
    return await writeVaultData(assertAuthorizedVault(vaultPath), bucket, data)
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

const defaultVaultsRoot = getLocalDefaultVaultsRoot()

const vaultLibrary = createVaultLibrary({ settingsPath: path.join(app.getPath('userData'), 'vault-library.json'), defaultRootPath: defaultVaultsRoot })
ipcMain.handle('vault:getSettings', () => vaultLibrary.getSettings())
ipcMain.handle('vault:setRoot', async (_event, rootPath: string) => {
  try { return { success: true, ...await vaultLibrary.setRoot(rootPath) } }
  catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) } }
})
ipcMain.handle('vault:duplicate', async (_event, { sourcePath, vaultName }: { sourcePath: string; vaultName: string }) => {
  try {
    const duplicated = await vaultLibrary.duplicateVault(sourcePath, vaultName)
    if (duplicated.vaultPath) {
      registerAuthorizedVault(duplicated.vaultPath)
    }
    return { success: true, ...duplicated }
  }
  catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) } }
})

// IPC: Discover known vaults (Pyrite default + Obsidian configs if present)
ipcMain.handle('vault:getKnownVaults', async () => {
  const vaults: { id: string; name: string; path: string; lastOpened: number }[] = []

  // 1. Default Pyrite Vault
  try {
    const docs = app.getPath('documents')
    const defaultVault = path.join(docs, 'Pyrite Vault')
    if (fs.existsSync(defaultVault)) {
      vaults.push({
        id: 'default-pyrite-vault',
        name: 'Pyrite Vault',
        path: defaultVault,
        lastOpened: Date.now()
      })
    }
  } catch (err) {
    console.warn('[Vault] Failed to read default docs path:', err)
  }

  // 2. Read Obsidian's obsidian.json if present
  try {
    const appData = process.env.APPDATA || path.join(app.getPath('home'), 'AppData', 'Roaming')
    const obsidianConfigPath = path.join(appData, 'obsidian', 'obsidian.json')
    if (fs.existsSync(obsidianConfigPath)) {
      const config = JSON.parse(fs.readFileSync(obsidianConfigPath, 'utf-8'))
      if (config.vaults && typeof config.vaults === 'object') {
        for (const [id, v] of Object.entries<any>(config.vaults)) {
          if (v && v.path && fs.existsSync(v.path)) {
            const vaultName = path.basename(v.path)
            if (!vaults.some(item => item.path.toLowerCase() === v.path.toLowerCase())) {
              vaults.push({
                id: `obsidian-${id}`,
                name: vaultName,
                path: v.path,
                lastOpened: v.ts || Date.now()
              })
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn('[Vault] Failed to read obsidian.json:', err)
  }

  for (const vault of await vaultLibrary.listManagedVaults()) {
    if (!vaults.some(item => path.resolve(item.path).toLowerCase() === path.resolve(vault.path).toLowerCase())) vaults.push(vault)
  }
  for (const v of vaults) {
    registerAuthorizedVault(v.path)
  }
  return vaults
})

// IPC: Create a new vault folder on disk with starter note
ipcMain.handle('vault:createVault', async (_event, { parentPath, vaultName }: { parentPath: string; vaultName: string }) => {
  try {
    const created = await vaultLibrary.createVault(parentPath, vaultName)
    if (created.vaultPath) {
      registerAuthorizedVault(created.vaultPath)
    }
    return { success: true, ...created }
  } catch (err: any) {
    return { success: false, error: err.message }
  }
})

// Recursively read all .md files in the vault folder
interface VaultFileResult {
  title: string
  folder: string
  filePath: string
  content: string
  createdAt: number
  updatedAt: number
}

function scanVaultDirectory(dir: string, baseDir: string): VaultFileResult[] {
  const results: VaultFileResult[] = []
  if (!fs.existsSync(dir)) return results

  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    // Ignore hidden files, git, node_modules, and build artifacts
    if (
      entry.name.startsWith('.') ||
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === 'build' ||
      entry.name === 'out' ||
      entry.name === '.next' ||
      entry.name === 'vendor' ||
      entry.name === 'release'
    ) continue

    if (entry.isDirectory()) {
      results.push(...scanVaultDirectory(fullPath, baseDir))
    } else if (entry.isFile() && (entry.name.endsWith('.md') || entry.name.endsWith('.markdown') || entry.name.endsWith('.txt') || entry.name.endsWith('.draw.json') || entry.name.endsWith('.draw.md') || entry.name.endsWith('.mindmap.json') || entry.name.endsWith('.mindmap.md') || entry.name.endsWith('.html') || entry.name.endsWith('.htm'))) {
      try {
        const stats = fs.statSync(fullPath)
        const content = fs.readFileSync(fullPath, 'utf-8')
        const relDir = path.relative(baseDir, dir)
        const folder = relDir && relDir !== '.' ? relDir.replace(/\\/g, '/') : 'Início'
        const title = entry.name.replace(/\.(mindmap\.json|mindmap\.md|draw\.json|draw\.md|md|markdown|txt|html|htm)$/i, '')

        results.push({
          title,
          folder,
          filePath: fullPath,
          content,
          createdAt: stats.birthtimeMs || stats.ctimeMs,
          updatedAt: stats.mtimeMs,
        })
      } catch (err) {
        console.error('Error reading file:', fullPath, err)
      }
    }
  }
  return results
}

function scanVaultDirectories(dir: string, baseDir: string): string[] {
  const results: string[] = []
  if (!fs.existsSync(dir)) return results

  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (
        entry.name.startsWith('.') ||
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name === 'build' ||
        entry.name === 'out' ||
        entry.name === '.next' ||
        entry.name === 'vendor' ||
        entry.name === 'release'
      ) continue

      const fullPath = path.join(dir, entry.name)
      const relDir = path.relative(baseDir, fullPath).replace(/\\/g, '/')
      if (relDir && relDir !== '.') {
        results.push(relDir)
      }
      results.push(...scanVaultDirectories(fullPath, baseDir))
    }
  } catch (err) {
    console.error('Error scanning vault directories:', dir, err)
  }
  return results
}

let vaultWatcher: fs.FSWatcher | null = null
let watchDebounceTimer: NodeJS.Timeout | null = null

function setupVaultWatcher(vaultPath: string) {
  if (vaultWatcher) {
    try { vaultWatcher.close() } catch {}
    vaultWatcher = null
  }
  if (!vaultPath || !fs.existsSync(vaultPath)) return

  try {
    vaultWatcher = fs.watch(vaultPath, { recursive: true }, (_eventType, filename) => {
      if (!filename) return
      // Ignore git, node_modules, dist, builds, temp files
      if (
        filename.includes('.git') ||
        filename.includes('node_modules') ||
        filename.includes('dist') ||
        filename.includes('release') ||
        filename.endsWith('.tmp') ||
        filename.startsWith('.')
      ) return

      if (watchDebounceTimer) clearTimeout(watchDebounceTimer)
      watchDebounceTimer = setTimeout(() => {
        win?.webContents.send('vault:changed', { filename })
      }, 350)
    })
  } catch (err) {
    console.error('Failed to setup vault watcher:', err)
  }
}

ipcMain.handle('vault:readVault', (_event, vaultPath: string) => {
  if (!vaultPath || !fs.existsSync(vaultPath)) return []
  assertAuthorizedVault(vaultPath)
  setupVaultWatcher(vaultPath)
  return scanVaultDirectory(vaultPath, vaultPath)
})

ipcMain.handle('vault:readFolders', (_event, vaultPath: string) => {
  if (!vaultPath || !fs.existsSync(vaultPath)) return []
  assertAuthorizedVault(vaultPath)
  return scanVaultDirectories(vaultPath, vaultPath)
})

ipcMain.handle('vault:importHtml', async (_event, { vaultPath, targetFolder }: { vaultPath: string; targetFolder?: string }) => {
  if (!win) return { success: false, error: 'Janela indisponível' }
  const result = await dialog.showOpenDialog(win, {
    title: 'Importar Arquivo HTML para o Cofre',
    buttonLabel: 'Importar HTML',
    filters: [
      { name: 'Arquivos HTML', extensions: ['html', 'htm'] },
      { name: 'Todos os Arquivos', extensions: ['*'] }
    ],
    properties: ['openFile', 'multiSelections']
  })

  if (result.canceled || result.filePaths.length === 0) {
    return { success: false, canceled: true }
  }

  const destFolder = targetFolder || 'Início'
  const destDir = destFolder && destFolder !== 'Início'
    ? path.join(vaultPath, destFolder.replace(/\//g, path.sep))
    : vaultPath

  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true })
  }

  const imported: VaultFileResult[] = []

  for (const srcPath of result.filePaths) {
    try {
      const baseName = path.basename(srcPath)
      const title = baseName.replace(/\.(html|htm)$/i, '')
      const targetName = baseName.toLowerCase().endsWith('.html') || baseName.toLowerCase().endsWith('.htm')
        ? baseName
        : `${baseName}.html`
      const destPath = path.join(destDir, targetName)

      fs.copyFileSync(srcPath, destPath)
      const stats = fs.statSync(destPath)
      const content = fs.readFileSync(destPath, 'utf-8')

      imported.push({
        title,
        folder: destFolder,
        filePath: destPath,
        content,
        createdAt: stats.birthtimeMs || stats.ctimeMs,
        updatedAt: stats.mtimeMs
      })
    } catch (err: any) {
      console.error('Erro ao importar arquivo:', srcPath, err)
    }
  }

  return { success: true, files: imported }
})

ipcMain.handle('vault:saveFile', (_event, { vaultPath, folder, title, content, exclusive, type, filePath: explicitFilePath, expectedRevisionHash }: { vaultPath: string; folder: string; title: string; content: string; exclusive?: boolean; type?: string; filePath?: string; expectedRevisionHash?: string }) => {
  try {
    assertAuthorizedVault(vaultPath)
    const safeTitle = title.replace(/[/\\?%*:|"<>]/g, '_').trim() || 'Sem título'
    const rawTargetDir = folder && folder !== 'Início' ? path.join(vaultPath, folder.replace(/\//g, path.sep)) : vaultPath
    const targetDir = resolveConfinedPath(vaultPath, rawTargetDir)

    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true })
    }

    let filePath = explicitFilePath ? resolveConfinedPath(vaultPath, explicitFilePath) : undefined
    if (!filePath) {
      const isHtml = type === 'html' || safeTitle.toLowerCase().endsWith('.html') || safeTitle.toLowerCase().endsWith('.htm')
      const baseName = isHtml
        ? (safeTitle.toLowerCase().endsWith('.html') || safeTitle.toLowerCase().endsWith('.htm') ? safeTitle : `${safeTitle}.html`)
        : `${safeTitle}.md`
      filePath = resolveConfinedPath(vaultPath, path.join(targetDir, baseName))
    }

    if (exclusive && fs.existsSync(filePath)) {
      const currentDiskContent = fs.readFileSync(filePath, 'utf-8')
      const currentHash = computeContentHash(currentDiskContent)
      return {
        success: false,
        alreadyExists: true,
        existingFilePath: filePath,
        currentRevisionHash: currentHash,
        error: `Já existe um documento "${safeTitle}" na pasta "${folder || 'Início'}". Escolha criar como nova revisão ou aprovar a substituição.`
      }
    }

    if (expectedRevisionHash && fs.existsSync(filePath)) {
      const currentDiskContent = fs.readFileSync(filePath, 'utf-8')
      const currentHash = computeContentHash(currentDiskContent)
      if (currentHash !== expectedRevisionHash) {
        return {
          success: false,
          conflict: true,
          currentRevisionHash: currentHash,
          error: 'Conflito de revisão: o arquivo foi modificado externamente ou por outra execução.'
        }
      }
    }

    fs.writeFileSync(filePath, content, { encoding: 'utf-8', flag: exclusive ? 'wx' : 'w' })
    const stats = fs.statSync(filePath)
    const revisionHash = computeContentHash(content)
    return { success: true, filePath, updatedAt: stats.mtimeMs, revisionHash }
  } catch (err: any) {
    console.error('Failed to save file to vault:', err)
    return { success: false, error: err.message }
  }
})

ipcMain.handle('vault:deleteFile', async (_event, filePath: string, vaultPath?: string) => {
  try {
    let effectiveVault = vaultPath
    if (!effectiveVault) {
      // Buscar o cofre autorizado que contém este arquivo; rejeitar se não pertencer a nenhum cofre autorizado
      const resolvedTarget = path.resolve(filePath)
      for (const v of authorizedVaults) {
        const rel = path.relative(v, resolvedTarget.toLowerCase())
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          effectiveVault = v
          break
        }
      }
    }
    const verifiedVault = assertAuthorizedVault(effectiveVault)
    const checkedPath = resolveConfinedPath(verifiedVault, filePath)
    if (fs.existsSync(checkedPath)) {
      await shell.trashItem(checkedPath)
      return { success: true }
    }
    return { success: false, error: 'File not found' }
  } catch (err: any) {
    console.error('Failed to trash file:', err)
    return { success: false, error: err.message }
  }
})

ipcMain.handle('vault:createFolder', (_event, { vaultPath, folderPath }: { vaultPath: string; folderPath: string }) => {
  try {
    assertAuthorizedVault(vaultPath)
    const targetDir = resolveConfinedPath(vaultPath, path.join(vaultPath, folderPath.replace(/\//g, path.sep)))
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true })
    }
    return { success: true }
  } catch (err: any) {
    return { success: false, error: err.message }
  }
})

// --- Auto Updater Logic ---
autoUpdater.autoDownload = true
autoUpdater.autoInstallOnAppQuit = true

function setupAutoUpdater() {
  if (!app.isPackaged) {
    console.log('[AutoUpdater] Dev mode: Skipping automatic update check')
    return
  }

  const logDir = app.getPath('userData')
  const updaterLogFile = path.join(logDir, 'updater.log')
  const logUpdater = (level: string, msg: string) => {
    try {
      const entry = `[${new Date().toISOString()}] [${level}] ${msg}\n`
      fs.appendFileSync(updaterLogFile, entry)
    } catch {}
  }

  autoUpdater.logger = {
    info: (msg: string) => { console.log('[AutoUpdater]', msg); logUpdater('INFO', msg) },
    warn: (msg: string) => { console.warn('[AutoUpdater]', msg); logUpdater('WARN', msg) },
    error: (msg: string) => { console.error('[AutoUpdater]', msg); logUpdater('ERROR', msg) },
    debug: (msg: string) => { logUpdater('DEBUG', msg) }
  }

  autoUpdater.on('checking-for-update', () => {
    win?.webContents.send('updater:status', { status: 'checking' })
  })

  autoUpdater.on('update-available', (info) => {
    win?.webContents.send('updater:status', { status: 'available', version: info.version })
  })

  autoUpdater.on('update-not-available', () => {
    win?.webContents.send('updater:status', { status: 'not-available' })
  })

  autoUpdater.on('download-progress', (progress) => {
    win?.webContents.send('updater:status', {
      status: 'downloading',
      percent: Math.round(progress.percent),
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    win?.webContents.send('updater:status', { status: 'downloaded', version: info.version })
  })

  autoUpdater.on('error', (err) => {
    console.error('[AutoUpdater] Error:', err)
    win?.webContents.send('updater:status', { status: 'error', error: err?.message || 'Update failed' })
  })

  const runCheck = async (attempt = 1) => {
    try {
      logUpdater('INFO', `Triggering checkForUpdates (attempt ${attempt})`)
      await autoUpdater.checkForUpdates()
    } catch (err: any) {
      logUpdater('WARN', `Update check failed (attempt ${attempt}): ${err?.message || err}`)
      if (attempt < 3) {
        setTimeout(() => runCheck(attempt + 1), 30000)
      }
    }
  }

  // Initial check 3 seconds after window opens
  setTimeout(() => runCheck(1), 3000)

  // Periodic check every 30 minutes while app is running
  setInterval(() => runCheck(1), 30 * 60 * 1000)
}

ipcMain.handle('updater:check', async () => {
  if (!app.isPackaged) {
    return { success: false, message: 'Dev mode' }
  }
  try {
    const result = await autoUpdater.checkForUpdates()
    return { success: true, updateInfo: result?.updateInfo }
  } catch (err: any) {
    return { success: false, error: err.message }
  }
})

ipcMain.handle('updater:quitAndInstall', () => {
  autoUpdater.quitAndInstall()
})

// ==========================================
// IPC: Secure AI Storage & LLM Chat Handlers
// ==========================================

// Memoria somente na sessao quando criptografia do SO (safeStorage) estiver indisponivel (P0)
const sessionMemoryApiKeys = new Map<string, string>()

interface StoredAiConfig {
  encryptedKey?: string
  isEncrypted?: boolean
  sessionOnly?: boolean
  model: string
  codeModel?: string
  useCustomCodeModel?: boolean
  imageModel?: string
  multimodal: boolean
  updatedAt: number
}

interface StoredAiCredentials {
  activeProvider: string
  providers: Record<string, StoredAiConfig>
}

function getAiCredentialsPath(): string {
  return path.join(app.getPath('userData'), 'pyrite_ai_secure.json')
}

function readAiCredentials(): StoredAiCredentials {
  const defaultData: StoredAiCredentials = {
    activeProvider: 'openrouter',
    providers: {
      openrouter: { model: 'google/gemini-2.5-flash', multimodal: true, updatedAt: Date.now() },
      gemini: { model: 'gemini-2.5-flash', multimodal: true, updatedAt: Date.now() },
      openai: { model: 'gpt-4o-mini', multimodal: true, updatedAt: Date.now() },
      deepseek: { model: 'deepseek-chat', multimodal: false, updatedAt: Date.now() }
    }
  }

  try {
    const credPath = getAiCredentialsPath()
    if (fs.existsSync(credPath)) {
      const raw = fs.readFileSync(credPath, 'utf-8')
      const parsed = JSON.parse(raw)
      return {
        activeProvider: parsed.activeProvider || defaultData.activeProvider,
        providers: {
          ...defaultData.providers,
          ...(parsed.providers || {})
        }
      }
    }
  } catch (err) {
    console.error('[AI Storage] Error reading credentials file:', err)
  }

  return defaultData
}

function saveAiCredentials(data: StoredAiCredentials) {
  try {
    const credPath = getAiCredentialsPath()
    fs.writeFileSync(credPath, JSON.stringify(data, null, 2), 'utf-8')
  } catch (err) {
    console.error('[AI Storage] Error writing credentials file:', err)
  }
}

ipcMain.handle('ai:saveConfig', async (_event, params: {
  provider: string
  apiKey?: string
  model: string
  codeModel?: string
  useCustomCodeModel?: boolean
  imageModel?: string
  multimodal: boolean
  setActive?: boolean
}) => {
  const creds = readAiCredentials()
  const p = (params.provider || 'openrouter').toLowerCase()
  if (!creds.providers) creds.providers = {}
  if (!creds.providers[p]) {
    creds.providers[p] = {
      model: params.model,
      multimodal: params.multimodal,
      updatedAt: Date.now()
    }
  }

  const entry = creds.providers[p]
  entry.model = params.model.trim()
  if (params.codeModel !== undefined) {
    entry.codeModel = params.codeModel.trim()
  }
  if (params.useCustomCodeModel !== undefined) {
    entry.useCustomCodeModel = !!params.useCustomCodeModel
  }
  if (params.imageModel !== undefined) {
    entry.imageModel = params.imageModel.trim()
  }
  entry.multimodal = !!params.multimodal
  entry.updatedAt = Date.now()

  if (params.setActive) {
    creds.activeProvider = p
  }

  if (params.apiKey && params.apiKey.trim().length > 0) {
    const key = params.apiKey.trim()
    try {
      if (safeStorage.isEncryptionAvailable()) {
        const encrypted = safeStorage.encryptString(key)
        entry.encryptedKey = encrypted.toString('base64')
        entry.isEncrypted = true
        entry.sessionOnly = false
        sessionMemoryApiKeys.delete(p)
      } else {
        // P0: Nunca gravar chave em base64 no disco quando safeStorage indisponível; manter somente na sessão em memória
        delete entry.encryptedKey
        entry.isEncrypted = false
        entry.sessionOnly = true
        sessionMemoryApiKeys.set(p, key)
      }
    } catch (err: any) {
      console.error('[AI Storage] Encryption error:', err)
      return { success: false, error: 'Falha ao criptografar chave: ' + err.message }
    }
  }

  saveAiCredentials(creds)
  return { success: true }
})

ipcMain.handle('ai:getAllConfigs', async () => {
  const creds = readAiCredentials()
  const summary: Record<string, {
    model: string
    codeModel?: string
    useCustomCodeModel?: boolean
    imageModel?: string
    multimodal: boolean
    hasKey: boolean
    isEncrypted: boolean
  }> = {}

  for (const [key, val] of Object.entries(creds.providers || {})) {
    const hasMemoryKey = sessionMemoryApiKeys.has(key)
    summary[key] = {
      model: val.model,
      codeModel: val.codeModel || '',
      useCustomCodeModel: !!val.useCustomCodeModel,
      imageModel: val.imageModel || '',
      multimodal: !!val.multimodal,
      hasKey: (!!val.encryptedKey && val.encryptedKey.length > 0) || hasMemoryKey,
      isEncrypted: !!val.isEncrypted
    }
  }

  return {
    activeProvider: creds.activeProvider || 'openrouter',
    providers: summary
  }
})

ipcMain.handle('ai:deleteKey', async (_event, provider: string) => {
  const creds = readAiCredentials()
  const p = (provider || '').toLowerCase()
  sessionMemoryApiKeys.delete(p)
  if (creds.providers?.[p]) {
    delete creds.providers[p].encryptedKey
    delete creds.providers[p].isEncrypted
    delete creds.providers[p].sessionOnly
    saveAiCredentials(creds)
  }
  return { success: true }
})

const activeAiRequests = new Map<string, AbortController>()

ipcMain.handle('ai:cancelChat', async (_event, requestId: string) => {
  if (requestId && activeAiRequests.has(requestId)) {
    try {
      activeAiRequests.get(requestId)?.abort()
    } catch {}
    activeAiRequests.delete(requestId)
  }
  return { success: true }
})

ipcMain.handle('ai:chat', async (_event, params: {
  provider: string
  model?: string
  messages: { role: string; content: string }[]
  temperature?: number
  requestId?: string
}) => {
  const creds = readAiCredentials()
  const p = (params.provider || creds.activeProvider || 'openrouter').toLowerCase()
  const entry = creds.providers?.[p]
  const memoryKey = sessionMemoryApiKeys.get(p)

  if (!entry?.encryptedKey && !memoryKey && p !== 'ollama') {
    return {
      success: false,
      error: `Chave de API não configurada para o provedor ${p.toUpperCase()}. Abra as configurações de IA para adicionar sua chave.`
    }
  }

  let apiKey = memoryKey || ''
  if (!apiKey && entry?.encryptedKey) {
    try {
      if (entry.isEncrypted && safeStorage.isEncryptionAvailable()) {
        const buf = Buffer.from(entry.encryptedKey, 'base64')
        apiKey = safeStorage.decryptString(buf)
      } else if (!entry.isEncrypted) {
        apiKey = Buffer.from(entry.encryptedKey, 'base64').toString('utf-8')
      } else {
        return { success: false, error: 'Criptografia do sistema indisponível para recuperar a chave salva.' }
      }
    } catch (err: any) {
      return { success: false, error: 'Falha ao descriptografar a chave do Windows DPAPI: ' + err.message }
    }
  }

  const defaultModels: Record<string, string> = {
    openrouter: 'google/gemini-2.5-flash',
    openai: 'gpt-4o',
    deepseek: 'deepseek-chat',
    gemini: 'gemini-2.5-flash',
    groq: 'llama-3.3-70b-versatile',
    ollama: 'llama3'
  }

  const model = params.model || entry?.model || defaultModels[p] || 'google/gemini-2.5-flash'

  const endpoints: Record<string, { url: string; headers: Record<string, string> }> = {
    openrouter: {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://pyrite.app',
        'X-Title': 'Pyrite'
      }
    },
    openai: {
      url: 'https://api.openai.com/v1/chat/completions',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      }
    },
    deepseek: {
      url: 'https://api.deepseek.com/chat/completions',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      }
    },
    gemini: {
      url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      }
    },
    groq: {
      url: 'https://api.groq.com/openai/v1/chat/completions',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      }
    },
    ollama: {
      url: 'http://localhost:11434/v1/chat/completions',
      headers: {
        'Authorization': `Bearer ${apiKey || 'ollama'}`
      }
    }
  }

  const config = endpoints[p] || endpoints.openrouter

  const controller = new AbortController()
  let timedOut = false
  const timeoutId = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, 60000)
  if (params.requestId) {
    activeAiRequests.set(params.requestId, controller)
  }

  try {
    const res = await fetch(config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...config.headers
      },
      body: JSON.stringify({
        model,
        messages: params.messages,
        temperature: params.temperature ?? 0.7
      }),
      signal: controller.signal
    })

    clearTimeout(timeoutId)
    if (params.requestId) activeAiRequests.delete(params.requestId)

    if (!res.ok) {
      const errText = await res.text()
      let errMsg = `Erro ${res.status}: ${res.statusText}`
      try {
        const json = JSON.parse(errText)
        if (json.error?.message) errMsg = json.error.message
      } catch {}
      return { success: false, error: errMsg }
    }

    const data: any = await res.json()
    const content = data?.choices?.[0]?.message?.content || ''
    return { success: true, text: content }
  } catch (err: any) {
    clearTimeout(timeoutId)
    if (params.requestId) activeAiRequests.delete(params.requestId)
    console.error('[AI Chat] Request failed:', err)
    if (err.name === 'AbortError') {
      if (!timedOut) {
        return { success: false, cancelled: true, error: 'Execução cancelada pelo usuário.' }
      }
      return { success: false, error: 'A solicitação excedeu o tempo limite (60 segundos). Verifique sua conexão ou status do provedor.' }
    }
    return { success: false, error: 'Falha ao conectar com o provedor: ' + err.message }
  }
})

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif'])

function sanitizeAssetBaseName(rawName: string): string {
  const cleaned = rawName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || 'imagem'
}

function getExtensionFromMime(mimeType?: string): string {
  const normalized = (mimeType || '').toLowerCase().split(';')[0].trim()
  switch (normalized) {
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg'
    case 'image/gif':
      return '.gif'
    case 'image/webp':
      return '.webp'
    case 'image/svg+xml':
      return '.svg'
    case 'image/bmp':
      return '.bmp'
    case 'image/avif':
      return '.avif'
    default:
      return '.png'
  }
}

// IPC: Pick one or more images via native dialog and copy them into <vault>/.pyrite/assets/
ipcMain.handle('vault:pickAndSaveImage', async (_event, params: { vaultPath: string }) => {
  try {
    if (!win) return { success: false, error: 'Janela indisponível.' }
    const authorizedVault = assertAuthorizedVault(params?.vaultPath)
    const result = await dialog.showOpenDialog(win, {
      title: 'Selecionar Imagem para a Nota',
      buttonLabel: 'Inserir Imagem',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Imagens', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif'] },
      ],
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true }
    }

    const assetsDir = path.join(authorizedVault, '.pyrite', 'assets')
    fs.mkdirSync(assetsDir, { recursive: true })

    const savedImages: { relativePath: string; alt: string; filePath: string }[] = []

    for (const sourcePath of result.filePaths) {
      if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) continue
      const origExt = path.extname(sourcePath).toLowerCase()
      const ext = ALLOWED_IMAGE_EXTS.has(origExt) ? origExt : '.png'
      const origBase = path.basename(sourcePath, origExt) || 'imagem'
      const safeBase = sanitizeAssetBaseName(origBase)
      const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
      const fileName = `${safeBase}-${uniqueSuffix}${ext}`
      const destPath = path.join(assetsDir, fileName)

      fs.copyFileSync(sourcePath, destPath)
      savedImages.push({
        relativePath: `.pyrite/assets/${fileName}`,
        alt: origBase,
        filePath: destPath,
      })
    }

    return { success: true, images: savedImages }
  } catch (error: any) {
    return { success: false, error: error?.message || 'Não foi possível importar a imagem.' }
  }
})

// IPC: Save a pasted or dropped image buffer into <vault>/.pyrite/assets/
ipcMain.handle('vault:saveImageBuffer', async (_event, params: {
  vaultPath: string
  dataBase64: string
  fileName?: string
  mimeType?: string
}) => {
  try {
    const authorizedVault = assertAuthorizedVault(params?.vaultPath)
    if (!params?.dataBase64) return { success: false, error: 'Dados de imagem inválidos.' }

    const assetsDir = path.join(authorizedVault, '.pyrite', 'assets')
    fs.mkdirSync(assetsDir, { recursive: true })

    const rawBase64 = params.dataBase64.includes(',')
      ? params.dataBase64.split(',').pop() || ''
      : params.dataBase64
    const buffer = Buffer.from(rawBase64, 'base64')

    const parsedExt = params.fileName ? path.extname(params.fileName).toLowerCase() : ''
    const ext = ALLOWED_IMAGE_EXTS.has(parsedExt) ? parsedExt : getExtensionFromMime(params.mimeType)
    const origBase = params.fileName ? path.basename(params.fileName, parsedExt) : 'imagem'
    const safeBase = sanitizeAssetBaseName(origBase)
    const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    const targetName = `${safeBase}-${uniqueSuffix}${ext}`
    const destPath = path.join(assetsDir, targetName)

    fs.writeFileSync(destPath, buffer)

    return {
      success: true,
      relativePath: `.pyrite/assets/${targetName}`,
      alt: origBase || 'imagem',
      filePath: destPath,
    }
  } catch (error: any) {
    return { success: false, error: error?.message || 'Não foi possível salvar a imagem no cofre.' }
  }
})

// IPC: Export a note HTML document to a PDF file chosen by the user
ipcMain.handle('vault:exportNotePdf', async (_event, params: { title: string; html: string }) => {
  let printWin: BrowserWindow | null = null
  try {
    if (!win) return { success: false, error: 'Janela indisponível.' }
    const rawTitle = (params?.title || 'Nota').trim()
    const safeFileName = rawTitle
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'Nota'

    const saveResult = await dialog.showSaveDialog(win, {
      title: 'Exportar Nota como PDF',
      defaultPath: path.join(app.getPath('documents'), `${safeFileName}.pdf`),
      buttonLabel: 'Exportar PDF',
      filters: [{ name: 'Documento PDF', extensions: ['pdf'] }],
    })

    if (saveResult.canceled || !saveResult.filePath) {
      return { success: false, canceled: true }
    }

    printWin = new BrowserWindow({
      show: false,
      width: 900,
      height: 1200,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })

    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(params.html || '')}`
    await printWin.loadURL(dataUrl)

    // Wait for all images (including pyrite-asset:// vault images) to finish loading
    await printWin.webContents.executeJavaScript(`
      Promise.all(
        Array.from(document.images).map(img =>
          img.complete
            ? Promise.resolve()
            : new Promise(resolve => {
                img.onload = resolve
                img.onerror = resolve
                setTimeout(resolve, 4000)
              })
        )
      )
    `).catch(() => {})

    const pdfBuffer = await printWin.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { marginType: 'default' },
    })

    fs.writeFileSync(saveResult.filePath, pdfBuffer)
    return { success: true, filePath: saveResult.filePath }
  } catch (error: any) {
    return { success: false, error: error?.message || 'Não foi possível exportar o PDF.' }
  } finally {
    if (printWin && !printWin.isDestroyed()) {
      printWin.close()
    }
  }
})

app.whenReady().then(() => {
  protocol.handle('pyrite-asset', async (request) => {
    try {
      const url = new URL(request.url)
      const vaultParam = url.searchParams.get('vault')
      const relPath = url.searchParams.get('path')
      if (!vaultParam || !relPath) return new Response('Bad Request', { status: 400 })
      const authorizedVault = assertAuthorizedVault(vaultParam)
      const resolved = resolveConfinedPath(authorizedVault, relPath)
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return new Response('Not Found', { status: 404 })
      }
      return net.fetch(pathToFileURL(resolved).toString())
    } catch {
      return new Response('Forbidden', { status: 403 })
    }
  })

  createWindow()
})

// Sidebar management: constrain every operation to the selected vault.
ipcMain.handle('vault:managePath', async (_event, params: { vaultPath: string; source: string; destination?: string; action: string }) => {
  try {
    const root = fs.realpathSync(params.vaultPath)
    const checked = (input: string) => {
      const resolved = path.resolve(input)
      const relative = path.relative(root, resolved)
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Caminho fora do cofre.')
      let ancestor = resolved
      while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor)
      const realRelative = path.relative(root, fs.realpathSync(ancestor))
      if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) throw new Error('Caminho fora do cofre.')
      return resolved
    }
    const source = checked(params.source)
    if (params.action === 'open') { const error = await shell.openPath(source); if (error) throw new Error(error) }
    else if (params.action === 'delete') await shell.trashItem(source)
    else if (params.action === 'copy' || params.action === 'move') {
      const destination = checked(params.destination || '')
      if (source === destination) return { success: true }
      const relative = path.relative(source, destination)
      if (fs.existsSync(source) && fs.statSync(source).isDirectory() && !relative.startsWith('..') && !path.isAbsolute(relative)) throw new Error('Destino dentro da própria pasta.')
      if (fs.existsSync(destination)) throw new Error('Já existe um arquivo ou pasta no destino.')
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      if (!fs.existsSync(source)) {
        return { success: true, sourceNotFound: true }
      }
      if (params.action === 'copy') fs.cpSync(source, destination, { recursive: true, force: false, errorOnExist: true })
      else fs.renameSync(source, destination)
    } else throw new Error('Operação inválida.')
    return { success: true }
  } catch (error: any) { return { success: false, error: error.message } }
})
