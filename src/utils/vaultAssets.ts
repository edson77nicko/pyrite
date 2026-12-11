export type ImageAlign = 'left' | 'center' | 'right'

export interface ImageMeta {
  align?: ImageAlign
  width?: number // percentage 15..100
}

export const IMAGE_METADATA = /^<!-- pyrite-img:(.*?) -->$/

export function clampImageWidth(width: number): number {
  return Math.max(15, Math.min(100, Math.round(width)))
}

export function parseImageMetadata(line: string): ImageMeta | null {
  const match = line.trim().match(IMAGE_METADATA)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[1])
    const meta: ImageMeta = {}
    if (parsed.align === 'left' || parsed.align === 'center' || parsed.align === 'right') {
      meta.align = parsed.align
    }
    if (typeof parsed.width === 'number' && Number.isFinite(parsed.width)) {
      meta.width = clampImageWidth(parsed.width)
    }
    return Object.keys(meta).length > 0 ? meta : null
  } catch {
    return null
  }
}

export function serializeImageMetadata(meta?: ImageMeta | null): string {
  if (!meta) return ''
  const payload: Record<string, unknown> = {}
  if (meta.align && meta.align !== 'center') payload.align = meta.align
  if (typeof meta.width === 'number' && Number.isFinite(meta.width) && clampImageWidth(meta.width) < 100) {
    payload.width = clampImageWidth(meta.width)
  }
  if (Object.keys(payload).length === 0) return ''
  return `<!-- pyrite-img:${JSON.stringify(payload)} -->`
}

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
