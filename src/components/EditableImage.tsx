import React, { useState, useRef, useEffect } from 'react'
import { AlignLeft, AlignCenter, AlignRight, Trash2 } from 'lucide-react'
import { clampImageWidth, resolveVaultImageSrc, type ImageAlign, type ImageMeta } from '../utils/vaultAssets'

interface EditableImageProps {
  rawSrc: string
  alt: string
  initialMeta?: ImageMeta
  readOnly: boolean
  onChange: (meta: ImageMeta) => void
  onDelete: () => void
}

const SIZE_PRESETS = [25, 50, 75, 100]

export const EditableImage: React.FC<EditableImageProps> = ({
  rawSrc,
  alt,
  initialMeta,
  readOnly,
  onChange,
  onDelete,
}) => {
  const [align, setAlign] = useState<ImageAlign>(initialMeta?.align || 'center')
  const [width, setWidth] = useState<number>(initialMeta?.width ? clampImageWidth(initialMeta.width) : 100)
  const [isSelected, setIsSelected] = useState(false)
  const [isResizing, setIsResizing] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const latestWidthRef = useRef(width)
  const latestAlignRef = useRef(align)

  latestWidthRef.current = width
  latestAlignRef.current = align

  useEffect(() => {
    const handleOutsideClick = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsSelected(false)
      }
    }
    document.addEventListener('pointerdown', handleOutsideClick)
    return () => document.removeEventListener('pointerdown', handleOutsideClick)
  }, [])

  const commit = (nextAlign: ImageAlign, nextWidth: number) => {
    const clamped = clampImageWidth(nextWidth)
    setAlign(nextAlign)
    setWidth(clamped)
    onChange({ align: nextAlign, width: clamped })
  }

  const startResize = (e: React.PointerEvent, side: 'left' | 'right') => {
    if (readOnly) return
    e.preventDefault()
    e.stopPropagation()

    const container = containerRef.current
    const frame = frameRef.current
    if (!container || !frame) return

    const containerWidth = container.getBoundingClientRect().width
    if (containerWidth <= 0) return

    const startX = e.clientX
    const startPxWidth = frame.getBoundingClientRect().width
    const factor = latestAlignRef.current === 'center' ? 2 : 1
    setIsResizing(true)
    setIsSelected(true)

    const target = e.currentTarget as HTMLElement
    try {
      target.setPointerCapture(e.pointerId)
    } catch {}

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) * (side === 'right' ? 1 : -1) * factor
      const nextPct = clampImageWidth(((startPxWidth + dx) / containerWidth) * 100)
      setWidth(nextPct)
      latestWidthRef.current = nextPct
    }

    const onUp = (ev: PointerEvent) => {
      try {
        target.releasePointerCapture(ev.pointerId)
      } catch {}
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      setIsResizing(false)
      commit(latestAlignRef.current, latestWidthRef.current)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const justifyClass =
    align === 'left' ? 'justify-start' : align === 'right' ? 'justify-end' : 'justify-center'

  const resolvedSrc = resolveVaultImageSrc(rawSrc)

  return (
    <div
      ref={containerRef}
      className={`w-full my-4 flex ${justifyClass} select-none`}
      onClick={(e) => {
        if (!readOnly) {
          e.stopPropagation()
          setIsSelected(true)
        }
      }}
    >
      <div
        ref={frameRef}
        style={{ width: `${width}%` }}
        className={`relative group/img inline-block max-w-full rounded-xl transition-shadow ${
          !readOnly && (isSelected || isResizing)
            ? 'ring-2 ring-[var(--accent)]/70'
            : !readOnly
              ? 'hover:ring-1 hover:ring-zinc-600/80'
              : ''
        }`}
      >
        {/* Floating controls toolbar (Alignment, Size presets, Delete) */}
        {!readOnly && (
          <div
            onMouseDown={e => e.preventDefault()}
            className={`absolute -top-10 left-1/2 -translate-x-1/2 z-30 flex items-center gap-1 px-2 py-1 rounded-xl bg-[#18181b]/95 backdrop-blur-md border border-zinc-700/80 shadow-2xl text-xs text-zinc-300 whitespace-nowrap transition-opacity ${
              isSelected || isResizing ? 'opacity-100 pointer-events-auto' : 'opacity-0 group-hover/img:opacity-100 pointer-events-none group-hover/img:pointer-events-auto'
            }`}
          >
            {/* Alignment buttons */}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); commit('left', width) }}
              className={`p-1 rounded-lg transition-colors cursor-pointer ${
                align === 'left' ? 'bg-zinc-700 text-white' : 'hover:bg-zinc-800 hover:text-white'
              }`}
              title="Alinhar à esquerda"
            >
              <AlignLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); commit('center', width) }}
              className={`p-1 rounded-lg transition-colors cursor-pointer ${
                align === 'center' ? 'bg-zinc-700 text-white' : 'hover:bg-zinc-800 hover:text-white'
              }`}
              title="Centralizar"
            >
              <AlignCenter className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); commit('right', width) }}
              className={`p-1 rounded-lg transition-colors cursor-pointer ${
                align === 'right' ? 'bg-zinc-700 text-white' : 'hover:bg-zinc-800 hover:text-white'
              }`}
              title="Alinhar à direita"
            >
              <AlignRight className="w-3.5 h-3.5" />
            </button>

            <div className="w-px h-4 bg-zinc-700/80 mx-0.5" />

            {/* Width preset buttons */}
            {SIZE_PRESETS.map(preset => (
              <button
                key={preset}
                type="button"
                onClick={(e) => { e.stopPropagation(); commit(align, preset) }}
                className={`px-1.5 py-0.5 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                  Math.abs(width - preset) <= 2
                    ? 'bg-zinc-700 text-white'
                    : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100'
                }`}
                title={`Largura ${preset}%`}
              >
                {preset}%
              </button>
            ))}

            <div className="w-px h-4 bg-zinc-700/80 mx-0.5" />

            {/* Delete image */}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onDelete() }}
              className="p-1 rounded-lg text-zinc-400 hover:text-rose-400 hover:bg-rose-500/20 transition-colors cursor-pointer"
              title="Remover imagem"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Image */}
        <img
          src={resolvedSrc}
          alt={alt || 'imagem'}
          draggable={false}
          className="w-full h-auto rounded-lg block object-contain"
        />

        {/* Drag resize handles (left & right edges) */}
        {!readOnly && (
          <>
            <div
              onPointerDown={e => startResize(e, 'left')}
              title="Arrastar para redimensionar"
              className={`absolute left-1.5 top-1/2 -translate-y-1/2 w-1.5 h-10 rounded-full bg-zinc-200/90 border border-zinc-800 shadow-md cursor-ew-resize transition-opacity z-20 ${
                isSelected || isResizing ? 'opacity-90' : 'opacity-0 group-hover/img:opacity-80'
              }`}
            />
            <div
              onPointerDown={e => startResize(e, 'right')}
              title="Arrastar para redimensionar"
              className={`absolute right-1.5 top-1/2 -translate-y-1/2 w-1.5 h-10 rounded-full bg-zinc-200/90 border border-zinc-800 shadow-md cursor-ew-resize transition-opacity z-20 ${
                isSelected || isResizing ? 'opacity-90' : 'opacity-0 group-hover/img:opacity-80'
              }`}
            />
          </>
        )}

        {/* Live width indicator while resizing */}
        {isResizing && (
          <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded-md bg-zinc-950/85 border border-zinc-700 text-[11px] font-mono text-zinc-100 shadow-lg pointer-events-none">
            {width}%
          </div>
        )}
      </div>
    </div>
  )
}
