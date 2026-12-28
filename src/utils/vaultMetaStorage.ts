const CUSTOM_SKILLS_KEY = 'pyrite_agent_custom_skills_v1'
const LEGACY_CUSTOM_SKILLS_KEY = 'pyrita_agent_custom_skills_v1'

export interface VaultMetaDocument {
  version: 1
  favorites: string[]
  customSkills: any[]
  updatedAt: number
}

let activeVaultPath: string | null = null
let activeVaultMeta: VaultMetaDocument = {
  version: 1,
  favorites: [],
  customSkills: [],
  updatedAt: 0
}

function isElectronDiskAvailable(vaultPath?: string | null): vaultPath is string {
  return Boolean(
    vaultPath &&
    vaultPath !== 'default' &&
    typeof window !== 'undefined' &&
    window.electronAPI?.isElectron &&
    window.electronAPI.readVaultData &&
    window.electronAPI.writeVaultData
  )
}

function dispatchMetaUpdated() {
  try {
    window.dispatchEvent(new CustomEvent('pyrite_vault_meta_updated', { detail: { vaultPath: activeVaultPath } }))
  } catch {}
}

function persistVaultMetaToDisk(vaultPath: string | null, doc: VaultMetaDocument): void {
  if (!isElectronDiskAvailable(vaultPath)) return
  window.electronAPI!.writeVaultData!(vaultPath, 'vault-meta', doc).catch(err => {
    console.warn('[VaultMetaStorage] Falha ao gravar .pyrite/vault-meta.json:', err)
  })
}

function readLegacyCustomSkills(): any[] {
  try {
    const raw = localStorage.getItem(CUSTOM_SKILLS_KEY) || localStorage.getItem(LEGACY_CUSTOM_SKILLS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed
    }
  } catch {}
  return []
}

export async function hydrateVaultMetaForVault(
  vaultPath: string | null,
  legacyFavoriteNoteIds: string[] = []
): Promise<VaultMetaDocument> {
  if (!isElectronDiskAvailable(vaultPath)) {
    activeVaultPath = null
    activeVaultMeta = {
      version: 1,
      favorites: [...legacyFavoriteNoteIds],
      customSkills: readLegacyCustomSkills(),
      updatedAt: Date.now()
    }
    return activeVaultMeta
  }

  activeVaultPath = vaultPath

  try {
    const diskDoc = await window.electronAPI!.readVaultData!<Partial<VaultMetaDocument>>(vaultPath, 'vault-meta')
    if (diskDoc && typeof diskDoc === 'object') {
      const favorites = Array.isArray(diskDoc.favorites)
        ? diskDoc.favorites.filter((id): id is string => typeof id === 'string')
        : []
      const customSkills = Array.isArray(diskDoc.customSkills) ? diskDoc.customSkills : []
      activeVaultMeta = {
        version: 1,
        favorites,
        customSkills,
        updatedAt: typeof diskDoc.updatedAt === 'number' ? diskDoc.updatedAt : Date.now()
      }
      dispatchMetaUpdated()
      return activeVaultMeta
    }
  } catch (err) {
    console.warn('[VaultMetaStorage] Falha ao ler .pyrite/vault-meta.json:', err)
  }

  // Primeira abertura sem vault-meta.json no disco: migra favoritos legados (se pertencentes a este cofre) e skills customizadas
  const legacySkills = readLegacyCustomSkills()
  const uniqueFavorites = Array.from(new Set(legacyFavoriteNoteIds.filter(Boolean)))
  activeVaultMeta = {
    version: 1,
    favorites: uniqueFavorites,
    customSkills: legacySkills,
    updatedAt: Date.now()
  }

  if (uniqueFavorites.length > 0 || legacySkills.length > 0) {
    persistVaultMetaToDisk(vaultPath, activeVaultMeta)
  }

  dispatchMetaUpdated()
  return activeVaultMeta
}

export function getVaultFavorites(): string[] {
  return activeVaultMeta.favorites
}

export function saveVaultFavorites(vaultPath: string | null, favorites: string[]): void {
  const unique = Array.from(new Set(favorites.filter(Boolean)))
  activeVaultMeta = {
    ...activeVaultMeta,
    version: 1,
    favorites: unique,
    updatedAt: Date.now()
  }
  if (vaultPath) activeVaultPath = vaultPath
  persistVaultMetaToDisk(vaultPath || activeVaultPath, activeVaultMeta)
  dispatchMetaUpdated()
}

export function getVaultCustomSkills(): any[] {
  if (activeVaultPath) {
    return Array.isArray(activeVaultMeta.customSkills) ? activeVaultMeta.customSkills : []
  }
  return readLegacyCustomSkills()
}

export function saveVaultCustomSkills(skills: any[], vaultPath?: string | null): void {
  const safeSkills = Array.isArray(skills) ? skills : []
  activeVaultMeta = {
    ...activeVaultMeta,
    version: 1,
    customSkills: safeSkills,
    updatedAt: Date.now()
  }
  const targetVault = vaultPath !== undefined ? vaultPath : activeVaultPath
  if (targetVault) {
    persistVaultMetaToDisk(targetVault, activeVaultMeta)
  } else {
    try {
      localStorage.setItem(CUSTOM_SKILLS_KEY, JSON.stringify(safeSkills))
    } catch {}
  }
  dispatchMetaUpdated()
}
