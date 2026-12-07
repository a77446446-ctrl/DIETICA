import { useEffect, useRef, useState } from 'react'
import { KaloriumIcon } from './KaloriumIcons'

export function DockCaptureButton({ onPhoto, onVoice }: { onPhoto: () => void; onVoice: () => void }) {
  const timer = useRef<number | undefined>(undefined)
  const held = useRef(false)
  const skipClick = useRef(false)
  const [voiceReady, setVoiceReady] = useState(false)

  function stopHolding() {
    window.clearTimeout(timer.current)
    held.current = false
    setVoiceReady(false)
  }

  useEffect(() => () => window.clearTimeout(timer.current), [])

  return (
    <button
      type="button"
      className={`dock-cam-btn${voiceReady ? ' is-voice-ready' : ''}`}
      title="Нажмите для фото. Удерживайте для голосового ввода."
      aria-label="Добавить фото еды"
      aria-description="Удерживайте для голосового ввода"
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return
        stopHolding()
        skipClick.current = false
        timer.current = window.setTimeout(() => {
          held.current = true
          setVoiceReady(true)
        }, 500)
      }}
      onPointerUp={(event) => {
        if (!event.isPrimary) return
        const voice = held.current
        stopHolding()
        if (voice) {
          skipClick.current = true
          onVoice()
        }
      }}
      onPointerCancel={stopHolding}
      onPointerLeave={stopHolding}
      onContextMenu={(event) => event.preventDefault()}
      onClick={(event) => {
        if (skipClick.current && event.detail !== 0) {
          skipClick.current = false
          return
        }
        onPhoto()
      }}
    >
      <KaloriumIcon name={voiceReady ? 'nadiktovat' : 'kamera'} className="w-7 h-7" variant="on-accent" />
    </button>
  )
}
