import { contextBridge, ipcRenderer } from 'electron'

export interface VaultFileItem {
  title: string
  folder: string
  filePath: string
  content: string
  createdAt: number
  updatedAt: number
}

const electronAPI = {
  isElectron: true,
  platform: process.platform,
  readCanvas: (vaultPath: string) => ipcRenderer.invoke('canvas:read', vaultPath),
  writeCanvas: (vaultPath: string, document: import('../src/utils/canvasBoards').CanvasDocument) => ipcRenderer.invoke('canvas:write', vaultPath, document),
  readAgentsStore: (vaultPath: string) => ipcRenderer.invoke('agents:readStore', vaultPath) as Promise<import('../src/types/agents').MultiAgentStoreState | null>,
  writeAgentsStore: (vaultPath: string, state: import('../src/types/agents').MultiAgentStoreState) => ipcRenderer.invoke('agents:writeStore', vaultPath, state) as Promise<{ success: boolean; revisionHash?: string; updatedAt?: number; error?: string }>,
  readVaultData: <T = unknown>(vaultPath: string, bucket: 'tasks' | 'ai-chats' | 'comments' | 'history' | 'vault-meta') =>
    ipcRenderer.invoke('vaultData:read', vaultPath, bucket) as Promise<T | null>,
  writeVaultData: (vaultPath: string, bucket: 'tasks' | 'ai-chats' | 'comments' | 'history' | 'vault-meta', data: unknown) =>
    ipcRenderer.invoke('vaultData:write', vaultPath, bucket, data) as Promise<{ success: boolean; updatedAt?: number; error?: string }>,
  managePath: (params: { vaultPath: string; source: string; destination?: string; action: 'copy' | 'move' | 'delete' | 'open' }) => ipcRenderer.invoke('vault:managePath', params),

  // Window Controls
  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximize: () => ipcRenderer.invoke('window:maximize') as Promise<boolean>,
  close: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized') as Promise<boolean>,
  toggleFullscreen: () => ipcRenderer.invoke('window:fullscreen') as Promise<boolean>,
  isFullscreen: () => ipcRenderer.invoke('window:isFullscreen') as Promise<boolean>,
  onMaximizedChange: (callback: (isMax: boolean) => void) => {
    const handler = (_event: any, isMax: boolean) => callback(isMax)
    ipcRenderer.on('window:maximizedChange', handler)
    return () => {
      ipcRenderer.removeListener('window:maximizedChange', handler)
    }
  },

  // Vault & File System
  getDefaultPath: () => ipcRenderer.invoke('vault:getDefaultPath') as Promise<string>,
  selectFolder: () => ipcRenderer.invoke('vault:selectFolder') as Promise<string | null>,
  readVault: (vaultPath: string) => ipcRenderer.invoke('vault:readVault', vaultPath) as Promise<VaultFileItem[]>,
  readFolders: (vaultPath: string) => ipcRenderer.invoke('vault:readFolders', vaultPath) as Promise<string[]>,
  saveFile: (params: { vaultPath: string; folder: string; title: string; content: string; exclusive?: boolean; type?: string; filePath?: string; expectedRevisionHash?: string }) =>
    ipcRenderer.invoke('vault:saveFile', params) as Promise<{ success: boolean; filePath?: string; updatedAt?: number; revisionHash?: string; conflict?: boolean; currentRevisionHash?: string; error?: string }>,
  deleteFile: (filePath: string, vaultPath?: string) =>
    ipcRenderer.invoke('vault:deleteFile', filePath, vaultPath) as Promise<{ success: boolean; error?: string }>,
  createFolder: (params: { vaultPath: string; folderPath: string }) =>
    ipcRenderer.invoke('vault:createFolder', params) as Promise<{ success: boolean; error?: string }>,
  revealInExplorer: (filePath: string) => ipcRenderer.invoke('vault:revealInExplorer', filePath),
  openInExplorer: (folderPath: string) => ipcRenderer.invoke('vault:openInExplorer', folderPath),
  getVaultSettings: () => ipcRenderer.invoke('vault:getSettings') as Promise<{ rootPath: string }>,
  setVaultRoot: (rootPath: string) => ipcRenderer.invoke('vault:setRoot', rootPath) as Promise<{ success: boolean; rootPath?: string; error?: string }>,
  duplicateVault: (params: { sourcePath: string; vaultName: string }) => ipcRenderer.invoke('vault:duplicate', params) as Promise<{ success: boolean; vaultPath?: string; error?: string }>,
  getKnownVaults: () => ipcRenderer.invoke('vault:getKnownVaults') as Promise<{ id: string; name: string; path: string; lastOpened: number }[]>,
  createVault: (params: { parentPath: string; vaultName: string }) =>
    ipcRenderer.invoke('vault:createVault', params) as Promise<{ success: boolean; vaultPath?: string; error?: string }>,
  importHtml: (params: { vaultPath: string; targetFolder?: string }) =>
    ipcRenderer.invoke('vault:importHtml', params) as Promise<{ success: boolean; canceled?: boolean; files?: VaultFileItem[]; error?: string }>,
  pickAndSaveImage: (params: { vaultPath: string }) =>
    ipcRenderer.invoke('vault:pickAndSaveImage', params) as Promise<{
      success: boolean
      canceled?: boolean
      images?: { relativePath: string; alt: string; filePath: string }[]
      error?: string
    }>,
  saveImageBuffer: (params: { vaultPath: string; dataBase64: string; fileName?: string; mimeType?: string }) =>
    ipcRenderer.invoke('vault:saveImageBuffer', params) as Promise<{
      success: boolean
      relativePath?: string
      alt?: string
      filePath?: string
      error?: string
    }>,
  exportNotePdf: (params: { title: string; html: string }) =>
    ipcRenderer.invoke('vault:exportNotePdf', params) as Promise<{
      success: boolean
      canceled?: boolean
      filePath?: string
      error?: string
    }>,
  onVaultChanged: (callback: (data: { filename?: string }) => void) => {
    const handler = (_event: any, data: any) => callback(data)
    ipcRenderer.on('vault:changed', handler)
    return () => {
      ipcRenderer.removeListener('vault:changed', handler)
    }
  },

  // Auto Updater
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  quitAndInstall: () => ipcRenderer.invoke('updater:quitAndInstall'),
  onUpdaterStatus: (callback: (data: any) => void) => {
    const handler = (_event: any, data: any) => callback(data)
    ipcRenderer.on('updater:status', handler)
    return () => {
      ipcRenderer.removeListener('updater:status', handler)
    }
  },

  // Secure AI Configuration and LLM Execution
  aiSaveConfig: (params: { provider: string; apiKey?: string; model: string; multimodal: boolean; setActive?: boolean }) =>
    ipcRenderer.invoke('ai:saveConfig', params) as Promise<{ success: boolean; error?: string }>,
  aiGetAllConfigs: () =>
    ipcRenderer.invoke('ai:getAllConfigs') as Promise<{
      activeProvider: string
      providers: Record<string, { model: string; multimodal: boolean; hasKey: boolean; isEncrypted: boolean }>
    }>,
  aiDeleteKey: (provider: string) =>
    ipcRenderer.invoke('ai:deleteKey', provider) as Promise<{ success: boolean }>,
  aiChat: (params: { provider: string; model?: string; messages: { role: string; content: string | any[] }[]; temperature?: number; requestId?: string }) =>
    ipcRenderer.invoke('ai:chat', params) as Promise<{ success: boolean; text?: string; error?: string; cancelled?: boolean }>,
  aiCancelChat: (requestId: string) =>
    ipcRenderer.invoke('ai:cancelChat', requestId) as Promise<{ success: boolean }>,
}

contextBridge.exposeInMainWorld('electronAPI', electronAPI)
