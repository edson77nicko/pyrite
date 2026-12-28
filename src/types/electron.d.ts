export interface VaultFileItem {
  title: string
  folder: string
  filePath: string
  content: string
  createdAt: number
  updatedAt: number
}

export interface ElectronAPI {
  readCanvas: (vaultPath: string) => Promise<import('../utils/canvasBoards').CanvasDocument | null>
  writeCanvas: (vaultPath: string, document: import('../utils/canvasBoards').CanvasDocument) => Promise<{ success: boolean; error?: string }>
  readAgentsStore?: (vaultPath: string) => Promise<import('./agents').MultiAgentStoreState | null>
  writeAgentsStore?: (vaultPath: string, state: import('./agents').MultiAgentStoreState) => Promise<{ success: boolean; revisionHash?: string; updatedAt?: number; error?: string }>
  readVaultData?: <T = unknown>(vaultPath: string, bucket: 'tasks' | 'ai-chats' | 'comments' | 'history' | 'vault-meta') => Promise<T | null>
  writeVaultData?: (vaultPath: string, bucket: 'tasks' | 'ai-chats' | 'comments' | 'history' | 'vault-meta', data: unknown) => Promise<{ success: boolean; updatedAt?: number; error?: string }>
  managePath: (params: { vaultPath: string; source: string; destination?: string; action: 'copy' | 'move' | 'delete' | 'open' }) => Promise<{ success: boolean; error?: string }>
  isElectron: boolean
  platform?: string
  minimize: () => Promise<void>
  maximize: () => Promise<boolean>
  close: () => Promise<void>
  isMaximized: () => Promise<boolean>
  onMaximizedChange: (callback: (isMax: boolean) => void) => () => void
  getDefaultPath: () => Promise<string>
  selectFolder: () => Promise<string | null>
  readVault: (vaultPath: string) => Promise<VaultFileItem[]>
  readFolders?: (vaultPath: string) => Promise<string[]>
  saveFile: (params: {
    vaultPath: string
    folder: string
    title: string
    content: string
    exclusive?: boolean
    type?: string
    filePath?: string
    expectedRevisionHash?: string
  }) => Promise<{ success: boolean; filePath?: string; updatedAt?: number; revisionHash?: string; conflict?: boolean; alreadyExists?: boolean; existingFilePath?: string; currentRevisionHash?: string; error?: string }>
  deleteFile: (filePath: string, vaultPath?: string) => Promise<{ success: boolean; error?: string }>
  createFolder: (params: { vaultPath: string; folderPath: string }) => Promise<{ success: boolean; error?: string }>
  revealInExplorer: (filePath: string) => Promise<void>
  openInExplorer: (folderPath: string) => Promise<void>
  getVaultSettings: () => Promise<{ rootPath: string }>
  setVaultRoot: (rootPath: string) => Promise<{ success: boolean; rootPath?: string; error?: string }>
  duplicateVault: (params: { sourcePath: string; vaultName: string }) => Promise<{ success: boolean; vaultPath?: string; error?: string }>
  getKnownVaults: () => Promise<{ id: string; name: string; path: string; lastOpened: number }[]>
  createVault: (params: { parentPath: string; vaultName: string }) => Promise<{ success: boolean; vaultPath?: string; error?: string }>
  importHtml: (params: { vaultPath: string; targetFolder?: string }) => Promise<{ success: boolean; canceled?: boolean; files?: VaultFileItem[]; error?: string }>
  pickAndSaveImage?: (params: { vaultPath: string }) => Promise<{
    success: boolean
    canceled?: boolean
    images?: { relativePath: string; alt: string; filePath: string }[]
    error?: string
  }>
  saveImageBuffer?: (params: { vaultPath: string; dataBase64: string; fileName?: string; mimeType?: string }) => Promise<{
    success: boolean
    relativePath?: string
    alt?: string
    filePath?: string
    error?: string
  }>
  exportNotePdf?: (params: { title: string; html: string }) => Promise<{
    success: boolean
    canceled?: boolean
    filePath?: string
    error?: string
  }>
  onVaultChanged: (callback: (data: { filename?: string }) => void) => () => void

  // Auto Updater
  checkForUpdates: () => Promise<void>
  quitAndInstall: () => Promise<void>
  onUpdaterStatus: (callback: (data: UpdaterStatusData) => void) => () => void

  // Secure AI Configuration and LLM Execution
  aiSaveConfig: (params: {
    provider: string
    apiKey?: string
    model: string
    codeModel?: string
    useCustomCodeModel?: boolean
    imageModel?: string
    multimodal: boolean
    setActive?: boolean
  }) => Promise<{ success: boolean; error?: string }>
  aiGetAllConfigs: () => Promise<{
    activeProvider: string
    providers: Record<string, {
      model: string
      codeModel?: string
      useCustomCodeModel?: boolean
      imageModel?: string
      multimodal: boolean
      hasKey: boolean
      isEncrypted: boolean
    }>
  }>
  aiDeleteKey: (provider: string) => Promise<{ success: boolean }>
  aiChat: (params: {
    provider: string
    model?: string
    messages: { role: string; content: string | any[] }[]
    temperature?: number
    requestId?: string
  }) => Promise<{ success: boolean; text?: string; canceled?: boolean; error?: string }>
  aiCancelChat?: (requestId: string) => Promise<{ success: boolean; canceled?: boolean }>
}

export type UpdaterStatusData =
  | { status: 'checking' }
  | { status: 'available'; version: string }
  | { status: 'not-available' }
  | { status: 'downloading'; percent: number }
  | { status: 'downloaded'; version: string }
  | { status: 'error'; error: string }

declare global {
  interface Window {
    electronAPI?: ElectronAPI
  }
}
