/**
 * Resolve image paths stored inside the user's vault (e.g. `.pyrite/assets/photo.png`)
 * to a renderable URL using the secure `pyrite-asset://` protocol in Electron.
 */
export function resolveVaultImageSrc(rawSrc: string, vaultPath?: string | null): string {
  if (!rawSrc) return ''
  const trimmed = rawSrc.trim()
  if (/^(https?:|data:|blob:|pyrite-asset:|file:)/i.test(trimmed)) {
    return trimmed
  }

  const activeVault =
    vaultPath ||
    (typeof localStorage !== 'undefined' ? localStorage.getItem('pyrite_electron_vault_path') : null)

  if (activeVault && typeof window !== 'undefined' && window.electronAPI?.isElectron) {
    return `pyrite-asset://local/?vault=${encodeURIComponent(activeVault)}&path=${encodeURIComponent(trimmed)}`
  }

  return trimmed
}

/**
 * Extract the original relative vault path if a rendered `pyrite-asset://` URL is passed.
 */
export function extractRawImageSrc(src: string): string {
  if (!src) return ''
  if (src.startsWith('pyrite-asset://')) {
    try {
      const parsed = new URL(src)
      const rel = parsed.searchParams.get('path')
      if (rel) return rel
    } catch {
      return src
    }
  }
  return src
}
