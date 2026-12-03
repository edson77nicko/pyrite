import React, { useState, useEffect, useMemo } from 'react'
import type { Note } from '../types'
import type { NoteVersionSnapshot, NoteVersionSource } from '../types/versionHistory'
import {
  getNoteVersions,
  saveNoteVersion,
  deleteNoteVersion
} from '../utils/versionHistoryStorage'
import {
  X,
  History,
  RotateCcw,
  Sparkles,
  Clock,
  BookmarkPlus,
  Trash2,
  FileText,
  GitCompare,
  Check
} from 'lucide-react'

interface NoteHistoryModalProps {
  note: Note
  isOpen: boolean
  onClose: () => void
  onRestoreVersion: (restoredContent: string, snapshot: NoteVersionSnapshot) => void
}

const formatTimestamp = (ts: number): string => {
  const date = new Date(ts)
  const now = new Date()
  const isToday =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear()

  const timeStr = date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  if (isToday) return `Hoje às ${timeStr}`
  const dateStr = date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' })
  return `${dateStr} às ${timeStr}`
}

const getSourceBadge = (source: NoteVersionSource) => {
  switch (source) {
    case 'ai-before-edit':
    case 'ai-before-replace':
      return {
        label: 'Antes da IA',
        icon: Sparkles,
        className: 'bg-amber-500/15 text-amber-300 border-amber-500/30'
      }
    case 'manual':
      return {
        label: 'Manual',
        icon: BookmarkPlus,
        className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
      }
    case 'before-restore':
      return {
        label: 'Antes de restaurar',
        icon: RotateCcw,
        className: 'bg-sky-500/15 text-sky-300 border-sky-500/30'
      }
    case 'autosave':
    default:
      return {
        label: 'Auto-save',
        icon: Clock,
        className: 'bg-zinc-800/90 text-zinc-300 border-zinc-700/80'
      }
  }
}

interface DiffLine {
  type: 'same' | 'added' | 'removed'
  text: string
}

// Simple line-based LCS diff comparing snapshot (old) vs current (new)
function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = (oldText || '').split('\n')
  const newLines = (newText || '').split('\n')

  // Guard against huge files for smooth UI performance
  if (oldLines.length * newLines.length > 250000) {
    const result: DiffLine[] = []
    const maxLen = Math.max(oldLines.length, newLines.length)
    for (let i = 0; i < maxLen; i++) {
      const o = oldLines[i]
      const n = newLines[i]
      if (o === n && o !== undefined) {
        result.push({ type: 'same', text: o })
      } else {
        if (o !== undefined) result.push({ type: 'removed', text: o })
        if (n !== undefined) result.push({ type: 'added', text: n })
      }
    }
    return result
  }

  const m = oldLines.length
  const n = newLines.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
  }

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      lines.push({ type: 'same', text: oldLines[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ type: 'removed', text: oldLines[i] })
      i++
    } else {
      lines.push({ type: 'added', text: newLines[j] })
      j++
    }
  }
  while (i < m) {
    lines.push({ type: 'removed', text: oldLines[i++] })
  }
  while (j < n) {
    lines.push({ type: 'added', text: newLines[j++] })
  }
  return lines
}

export const NoteHistoryModal: React.FC<NoteHistoryModalProps> = ({
  note,
  isOpen,
  onClose,
  onRestoreVersion
}) => {
  const [versions, setVersions] = useState<NoteVersionSnapshot[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'preview' | 'diff'>('preview')
  const [savedManualToast, setSavedManualToast] = useState(false)
  const [restoredToast, setRestoredToast] = useState(false)

  useEffect(() => {
    if (!isOpen) return
    const load = () => {
      const list = getNoteVersions(note.id)
      setVersions(list)
      setSelectedId(prev => {
        if (prev && list.some(v => v.id === prev)) return prev
        return list[0]?.id || null
      })
    }
    load()

    const onUpdate = (e: Event) => {
      const custom = e as CustomEvent
      if (!custom.detail?.noteId || custom.detail.noteId === note.id) {
        load()
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('pyrite_history_updated', onUpdate)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pyrite_history_updated', onUpdate)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [isOpen, note.id, onClose])

  const selectedVersion = useMemo(
    () => versions.find(v => v.id === selectedId) || versions[0] || null,
    [versions, selectedId]
  )

  const diffLines = useMemo(() => {
    if (!selectedVersion || viewMode !== 'diff') return []
    return computeLineDiff(note.content || '', selectedVersion.content || '')
  }, [selectedVersion, viewMode, note.content])

  if (!isOpen) return null

  const handleSaveManualSnapshot = () => {
    const snap = saveNoteVersion(note, 'manual', 'Versão salva manualmente')
    if (snap) {
      setSelectedId(snap.id)
      setSavedManualToast(true)
      setTimeout(() => setSavedManualToast(false), 2500)
    }
  }

  const handleRestore = (snapshot: NoteVersionSnapshot) => {
    // Save current state before restoring so the restore itself is 100% reversible
    saveNoteVersion(note, 'before-restore', `Antes de restaurar versão de ${formatTimestamp(snapshot.createdAt)}`)
    onRestoreVersion(snapshot.content, snapshot)
    setRestoredToast(true)
    setTimeout(() => {
      setRestoredToast(false)
      onClose()
    }, 900)
  }

  const handleDelete = (e: React.MouseEvent, versionId: string) => {
    e.stopPropagation()
    deleteNoteVersion(note.id, versionId)
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4 animate-in fade-in duration-150"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="w-full max-w-4xl h-[80vh] bg-[#0e0f13] border border-zinc-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-zinc-200">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 bg-[#121319] border-b border-zinc-800/90 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-[var(--accent)]/15 border border-[var(--accent)]/25 text-[var(--accent)] flex items-center justify-center shrink-0">
              <History className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-zinc-100 truncate">
                Histórico de Versões — {note.title}
              </h2>
              <p className="text-[11px] text-zinc-400">
                {versions.length === 0
                  ? 'Nenhuma versão anterior salva ainda'
                  : `${versions.length} ${versions.length === 1 ? 'versão salva' : 'versões salvas'} • Restauração reversível`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleSaveManualSnapshot}
              className="px-3 py-1.5 rounded-lg text-xs font-medium bg-zinc-800/90 hover:bg-zinc-700/90 text-zinc-100 border border-zinc-700/80 transition-colors flex items-center gap-1.5 cursor-pointer"
              title="Salvar o estado atual da nota no histórico"
            >
              {savedManualToast ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-300">Versão salva!</span>
                </>
              ) : (
                <>
                  <BookmarkPlus className="w-3.5 h-3.5 text-[var(--accent)]" />
                  <span>Salvar versão atual</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors cursor-pointer"
              title="Fechar histórico"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Main Split Body */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          {/* Left List: Version Timeline */}
          <div className="w-72 border-r border-zinc-800/80 bg-[#101116] flex flex-col shrink-0">
            <div className="px-3.5 py-2 border-b border-zinc-800/60 text-[10px] font-mono uppercase tracking-wider text-zinc-500">
              Linha do Tempo
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1.5 custom-chat-scrollbar">
              {versions.length === 0 ? (
                <div className="p-4 text-center space-y-2 mt-6">
                  <History className="w-8 h-8 text-zinc-700 mx-auto" />
                  <p className="text-xs text-zinc-400">
                    Nenhuma versão anterior registrada para esta nota.
                  </p>
                  <p className="text-[11px] text-zinc-500 leading-relaxed">
                    Versões são salvas automaticamente antes de alterações da IA, durante edições ou quando você clica em "Salvar versão atual".
                  </p>
                </div>
              ) : (
                versions.map(v => {
                  const badge = getSourceBadge(v.source)
                  const BadgeIcon = badge.icon
                  const isSelected = selectedVersion?.id === v.id
                  const charDelta = v.charCount - (note.content?.length || 0)

                  return (
                    <div
                      key={v.id}
                      onClick={() => setSelectedId(v.id)}
                      className={`group p-2.5 rounded-xl border transition-all cursor-pointer ${
                        isSelected
                          ? 'bg-[var(--accent)]/12 border-[var(--accent)]/40 shadow-sm'
                          : 'bg-zinc-900/40 border-zinc-800/70 hover:bg-zinc-900/80 hover:border-zinc-700/80'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5 mb-1">
                        <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium ${badge.className}`}>
                          <BadgeIcon className="w-2.5 h-2.5" />
                          <span>{badge.label}</span>
                        </span>

                        <button
                          type="button"
                          onClick={(e) => handleDelete(e, v.id)}
                          className="opacity-0 group-hover:opacity-100 p-1 rounded text-zinc-500 hover:text-rose-400 hover:bg-zinc-800 transition-all cursor-pointer"
                          title="Excluir esta versão do histórico"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>

                      <div className="text-[11px] font-medium text-zinc-200">
                        {formatTimestamp(v.createdAt)}
                      </div>

                      {v.label && (
                        <div className="text-[10px] text-zinc-400 truncate mt-0.5" title={v.label}>
                          {v.label}
                        </div>
                      )}

                      <div className="flex items-center gap-2 mt-1.5 text-[10px] text-zinc-500 font-mono">
                        <span>{v.wordCount} pal.</span>
                        <span>•</span>
                        <span>{v.charCount} car.</span>
                        {charDelta !== 0 && (
                          <span className={charDelta > 0 ? 'text-emerald-400/80' : 'text-rose-400/80'}>
                            ({charDelta > 0 ? `+${charDelta}` : charDelta})
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>

          {/* Right Panel: Preview & Diff */}
          <div className="flex-1 flex flex-col min-w-0 bg-[#0c0d11]">
            {selectedVersion ? (
              <>
                <div className="flex items-center justify-between px-4 py-2.5 bg-[#111218] border-b border-zinc-800/80 shrink-0 gap-2">
                  <div className="flex items-center gap-1 bg-zinc-900/90 p-0.5 rounded-lg border border-zinc-800">
                    <button
                      type="button"
                      onClick={() => setViewMode('preview')}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors flex items-center gap-1.5 cursor-pointer ${
                        viewMode === 'preview'
                          ? 'bg-zinc-800 text-zinc-100 shadow-xs'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      <FileText className="w-3 h-3" />
                      <span>Conteúdo da Versão</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('diff')}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors flex items-center gap-1.5 cursor-pointer ${
                        viewMode === 'diff'
                          ? 'bg-zinc-800 text-zinc-100 shadow-xs'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      <GitCompare className="w-3 h-3" />
                      <span>Comparar com Atual</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleRestore(selectedVersion)}
                    className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500 hover:bg-emerald-600 text-zinc-950 transition-colors shadow-sm flex items-center gap-1.5 cursor-pointer"
                  >
                    {restoredToast ? (
                      <>
                        <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                        <span>Restaurado!</span>
                      </>
                    ) : (
                      <>
                        <RotateCcw className="w-3.5 h-3.5 stroke-[2.5]" />
                        <span>Restaurar esta versão</span>
                      </>
                    )}
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 custom-chat-scrollbar">
                  {viewMode === 'preview' ? (
                    <pre className="text-xs font-mono text-zinc-200 whitespace-pre-wrap leading-relaxed select-text">
                      {selectedVersion.content || '(Conteúdo vazio)'}
                    </pre>
                  ) : (
                    <div className="space-y-0.5 font-mono text-[11px] leading-relaxed select-text">
                      <div className="text-[10px] text-zinc-500 mb-2 pb-1.5 border-b border-zinc-800/80">
                        Comparando <span className="text-rose-400">Conteúdo Atual</span> → <span className="text-emerald-400">Esta Versão (ao restaurar)</span>
                      </div>
                      {diffLines.every(l => l.type === 'same') ? (
                        <div className="text-xs text-zinc-400 py-4 text-center">
                          Esta versão possui exatamente o mesmo conteúdo atual da nota.
                        </div>
                      ) : (
                        diffLines.map((line, idx) => (
                          <div
                            key={idx}
                            className={`px-2 py-0.5 rounded-xs whitespace-pre-wrap break-words ${
                              line.type === 'added'
                                ? 'bg-emerald-950/35 text-emerald-300 border-l-2 border-emerald-500/70'
                                : line.type === 'removed'
                                ? 'bg-rose-950/35 text-rose-300 border-l-2 border-rose-500/70'
                                : 'text-zinc-400'
                            }`}
                          >
                            <span className="inline-block w-4 select-none opacity-60">
                              {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                            </span>
                            {line.text || ' '}
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center text-center p-6 text-zinc-500">
                <History className="w-10 h-10 text-zinc-800 mb-3" />
                <p className="text-sm text-zinc-400 font-medium">Selecione ou salve uma versão</p>
                <p className="text-xs text-zinc-500 max-w-sm mt-1">
                  O Pyrite cria backups automáticos antes de qualquer alteração feita pelo Assistente de IA e durante suas edições.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
