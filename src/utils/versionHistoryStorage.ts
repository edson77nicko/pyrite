import type { Note } from '../types'
import type { NoteVersionSnapshot, NoteVersionSource } from '../types/versionHistory'

const STORAGE_PREFIX = 'pyrite_note_history_v1_'
const MAX_VERSIONS_PER_NOTE = 40
const AUTOSAVE_MIN_INTERVAL_MS = 2 * 60 * 1000 // 2 minutes
const AUTOSAVE_SIGNIFICANT_DIFF_CHARS = 200

const countWords = (text: string): number => {
  const trimmed = (text || '').trim()
  if (!trimmed) return 0
  return trimmed.split(/\s+/).length
}

const dispatchHistoryUpdated = (noteId: string) => {
  try {
    window.dispatchEvent(new CustomEvent('pyrite_history_updated', { detail: { noteId } }))
  } catch {}
}

export const getNoteVersions = (noteId: string): NoteVersionSnapshot[] => {
  if (!noteId) return []
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${noteId}`)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return parsed.sort((a, b) => b.createdAt - a.createdAt)
      }
    }
  } catch (err) {
    console.error('Failed to read note version history:', err)
  }
  return []
}

const persistNoteVersions = (noteId: string, versions: NoteVersionSnapshot[]): void => {
  if (!noteId) return
  const trimmed = versions.slice(0, MAX_VERSIONS_PER_NOTE)
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${noteId}`, JSON.stringify(trimmed))
    dispatchHistoryUpdated(noteId)
  } catch (err) {
    // If localStorage quota is hit, trim older snapshots and retry once
    try {
      const reduced = trimmed.slice(0, Math.max(5, Math.floor(trimmed.length / 2)))
      localStorage.setItem(`${STORAGE_PREFIX}${noteId}`, JSON.stringify(reduced))
      dispatchHistoryUpdated(noteId)
    } catch (retryErr) {
      console.error('Failed to persist note version history:', retryErr, err)
    }
  }
}

export const saveNoteVersion = (
  note: Pick<Note, 'id' | 'title' | 'content'>,
  source: NoteVersionSource,
  label?: string
): NoteVersionSnapshot | null => {
  if (!note?.id) return null
  const content = note.content ?? ''
  const existing = getNoteVersions(note.id)

  // Avoid duplicate consecutive snapshots with identical content (unless manual snapshot with custom label)
  if (existing.length > 0 && existing[0].content === content && source !== 'manual') {
    // If an AI edit is about to happen and the last snapshot was autosave with same content,
    // upgrade/record the AI label or return existing snapshot so quick-undo can reference it.
    if (source === 'ai-before-edit' || source === 'ai-before-replace') {
      const updatedTop: NoteVersionSnapshot = {
        ...existing[0],
        source,
        label: label || existing[0].label,
        createdAt: Date.now()
      }
      persistNoteVersions(note.id, [updatedTop, ...existing.slice(1)])
      return updatedTop
    }
    return existing[0]
  }

  const snapshot: NoteVersionSnapshot = {
    id: `ver_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    noteId: note.id,
    noteTitle: note.title || 'Sem título',
    content,
    createdAt: Date.now(),
    source,
    label,
    charCount: content.length,
    wordCount: countWords(content)
  }

  persistNoteVersions(note.id, [snapshot, ...existing])
  return snapshot
}

export const maybeAutoSaveNoteVersion = (
  prevNote: Pick<Note, 'id' | 'title' | 'content'>,
  nextContent: string
): NoteVersionSnapshot | null => {
  if (!prevNote?.id) return null
  const prevContent = prevNote.content ?? ''
  if (prevContent === (nextContent ?? '')) return null
  if (!prevContent.trim()) return null

  const existing = getNoteVersions(prevNote.id)
  if (existing.length === 0) {
    return saveNoteVersion(prevNote, 'autosave', 'Versão anterior salva automaticamente')
  }

  const latest = existing[0]
  if (latest.content === prevContent) return null

  const elapsed = Date.now() - latest.createdAt
  const charDiff = Math.abs(prevContent.length - latest.content.length)

  if (elapsed >= AUTOSAVE_MIN_INTERVAL_MS || charDiff >= AUTOSAVE_SIGNIFICANT_DIFF_CHARS) {
    return saveNoteVersion(prevNote, 'autosave', 'Backup automático')
  }

  return null
}

export const getNoteVersionById = (noteId: string, versionId: string): NoteVersionSnapshot | null => {
  const versions = getNoteVersions(noteId)
  return versions.find(v => v.id === versionId) || null
}

export const deleteNoteVersion = (noteId: string, versionId: string): void => {
  if (!noteId || !versionId) return
  const remaining = getNoteVersions(noteId).filter(v => v.id !== versionId)
  persistNoteVersions(noteId, remaining)
}

export const clearNoteVersions = (noteId: string): void => {
  if (!noteId) return
  try {
    localStorage.removeItem(`${STORAGE_PREFIX}${noteId}`)
    dispatchHistoryUpdated(noteId)
  } catch {}
}
