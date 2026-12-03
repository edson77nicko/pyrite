export type NoteVersionSource =
  | 'manual'
  | 'autosave'
  | 'ai-before-edit'
  | 'ai-before-replace'
  | 'before-restore'

export interface NoteVersionSnapshot {
  id: string
  noteId: string
  noteTitle: string
  content: string
  createdAt: number
  source: NoteVersionSource
  label?: string
  charCount: number
  wordCount: number
}
