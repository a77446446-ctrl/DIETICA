import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type {
  AiFoodJob,
  AiPublicStatus,
  AnalyzedFoodDraft,
  AnalyzeFoodResponse,
  DiaryEntry,
  FoodAlternativeOption,
  FoodAnalysisMode,
  FoodLabelDraft,
  FoodItem,
  MealSchedule,
  MealType,
  UserProfile,
} from '@/types'
import { DEFAULT_MEAL_SCHEDULE, MEAL_LABELS, analyzeTextLocally, canAutoLogFood, guessMealBySchedule, updateTeaSugarFromText } from '@/lib/nutrition'
import { createSpeechPauseDetector, SPEECH_PAUSE_MS } from '@/lib/voiceActivity'
import { evaluateFoodAgainstHealth } from '@/lib/healthLabs'
import { api } from '@/lib/api'
import { getMaxLaunchData, readMaxQrCode, requestMaxCameraAccess, requestMaxMicrophoneAccess } from '@/lib/max'
import { getProductCode } from '@/lib/productCode'
import { FoodArt } from './FoodArt'
import { KaloriumIcon } from './KaloriumIcons'
import { LabAdvice } from './LabAdvice'

interface AiAssistantModalProps {
  open: boolean
  initialMode: FoodAnalysisMode | 'barcode'
  mealHint?: MealType
  initialQuery?: string
  autoStartVoice?: boolean
  mealSchedule?: MealSchedule
  profile?: UserProfile
  selectedDate: string
  aiStatus: AiPublicStatus
  allFoods: FoodItem[]
  activeJob?: AiFoodJob | null
  onJobUpdated?: (job: AiFoodJob | null) => void
  onDismissJob?: (jobId?: string) => Promise<void>
  onClose: () => void
  onSaveItems: (
    items: Array<Partial<DiaryEntry> & { mealType: MealType; date: string; name: string }>,
    replaceIds?: string[],
  ) => Promise<DiaryEntry[]>
  onDeleteItems: (ids: string[]) => Promise<void>
  onCatalogUpdated?: (catalogTotal?: number, communityCount?: number, customFoods?: FoodItem[]) => void
  onNotify?: (msg: string) => void
}

type HistoryTurn = { role: 'user' | 'assistant'; text?: string; imageBase64?: string }
type FoodDraft = {
  result: AnalyzeFoodResponse | null
  items: AnalyzedFoodDraft[]
  meal: MealType
  mealChoice: 'auto' | MealType
  history: HistoryTurn[]
  savedIds: string[]
  recorded: boolean
  lastQuery: string
  clarification: string
}

const IDLE_BARS = [9, 12, 16, 20, 24, 20, 16, 12, 9]
const ESTIMATE_LABEL = { catalog: 'Оценка по каталогу', assistant: 'Оценка ассистента' } as const

function AnalyzingBanner({
  title,
  subtitle,
  queuePosition,
  onRunInBackground,
}: {
  title: string
  subtitle: string
  queuePosition?: number
  onRunInBackground?: () => void
}) {
  return (
    <div className="assistant-analyzing" role="status" aria-live="polite">
      <div className="assistant-analyzing-orbit" aria-hidden="true">
        <svg className="assistant-analyzing-trace" viewBox="0 0 42 42" fill="none">
          <rect className="assistant-analyzing-track" x="1.5" y="1.5" width="39" height="39" rx="11" />
          <rect
            className="assistant-analyzing-runner"
            x="1.5"
            y="1.5"
            width="39"
            height="39"
            rx="11"
            pathLength={100}
          />
        </svg>
        <KaloriumIcon name="pribory" className="w-[18px] h-[18px]" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-bold text-[var(--accent-ink)] leading-snug">{title}</div>
        <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-snug">
          {queuePosition && queuePosition > 0
            ? `Перед вами в очереди: ${queuePosition}. ${subtitle}`
            : subtitle}
        </div>
        {onRunInBackground && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button type="button" onClick={onRunInBackground} className="assistant-bg-minimize">
              Продолжить в фоне
            </button>
            <span className="text-[11px] text-[var(--text-muted)]">
              Когда будет готово, окно откроется само
            </span>
          </div>
        )}
      </div>
    </div>
  )
}

function compressImageDataUrl(source: HTMLVideoElement | HTMLImageElement, maxSide = 768): string {
  const w = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth
  const h = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight
  if (!w || !h) return ''
  const scale = Math.min(1, maxSide / Math.max(w, h))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(w * scale))
  canvas.height = Math.max(1, Math.round(h * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.78)
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    const timer = window.setTimeout(() => reader.abort(), 4000)
    reader.onloadend = () => {
      window.clearTimeout(timer)
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('Не удалось прочитать аудиозапись'))
    }
    reader.readAsDataURL(blob)
  })
}

function encodeMono16kWavBase64(audioBuffer: AudioBuffer): string {
  const targetRate = 16000
  const sourceRate = audioBuffer.sampleRate || targetRate
  const channels = audioBuffer.numberOfChannels || 1
  const sourceLen = audioBuffer.length
  const mono = new Float32Array(sourceLen)
  for (let ch = 0; ch < channels; ch++) {
    const data = audioBuffer.getChannelData(ch)
    for (let i = 0; i < sourceLen; i++) mono[i] += data[i] / channels
  }
  const ratio = sourceRate / targetRate
  const targetLen = Math.max(1, Math.round(sourceLen / ratio))
  const pcm = new Int16Array(targetLen)
  for (let i = 0; i < targetLen; i++) {
    const srcIdx = Math.min(sourceLen - 1, Math.floor(i * ratio))
    const sample = Math.max(-1, Math.min(1, mono[srcIdx]))
    pcm[i] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767)
  }
  const wavBytes = new ArrayBuffer(44 + pcm.length * 2)
  const view = new DataView(wavBytes)
  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + pcm.length * 2, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, targetRate, true)
  view.setUint32(28, targetRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, pcm.length * 2, true)
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i], true)

  const bytes = new Uint8Array(wavBytes)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

async function encodeAudioBlobForTranscribe(blob: Blob, acceptsRecordedFormat: boolean): Promise<{ audioBase64: string; format: string }> {
  const AudioCtx = acceptsRecordedFormat ? undefined : window.AudioContext || (window as any).webkitAudioContext
  if (AudioCtx) {
    let ctx: AudioContext | null = null
    let timer: number | undefined
    try {
      ctx = new AudioCtx()
      const decoded = await Promise.race([
        blob.arrayBuffer().then((bytes) => ctx!.decodeAudioData(bytes)),
        new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error('Не удалось декодировать запись')), 3500) }),
      ])
      return { audioBase64: encodeMono16kWavBase64(decoded), format: 'wav' }
    } catch {
      // Если браузер не декодировал формат, отправим исходный контейнер
    } finally {
      window.clearTimeout(timer)
      void ctx?.close().catch(() => {})
    }
  }
  const dataUrl = await blobToDataUrl(blob)
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const mime = (blob.type || '').toLowerCase()
  const format = mime.includes('mp4') || mime.includes('m4a')
    ? 'mp4'
    : mime.includes('ogg')
      ? 'ogg'
      : mime.includes('wav')
        ? 'wav'
        : 'webm'
  return { audioBase64: base64, format }
}

function fileToCompressedDataUrl(file: File, maxSide?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const img = new Image()
      img.onload = () => resolve(compressImageDataUrl(img, maxSide))
      img.onerror = () => reject(new Error('Не удалось прочитать изображение'))
      img.src = String(reader.result)
    }
    reader.onerror = () => reject(new Error('Ошибка чтения файла'))
    reader.readAsDataURL(file)
  })
}

export const AiAssistantModal: React.FC<AiAssistantModalProps> = ({
  open,
  initialMode,
  mealHint,
  initialQuery,
  autoStartVoice,
  mealSchedule,
  profile,
  selectedDate,
  aiStatus,
  allFoods,
  activeJob,
  onJobUpdated,
  onDismissJob,
  onClose,
  onSaveItems,
  onDeleteItems,
  onCatalogUpdated,
  onNotify,
}) => {
  const schedule = mealSchedule || DEFAULT_MEAL_SCHEDULE
  const analysisEpoch = useRef(0)
  const cameraEpoch = useRef(0)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const voiceInputRef = useRef<HTMLTextAreaElement>(null)
  const draftsByMode = useRef<Partial<Record<FoodAnalysisMode, FoodDraft>>>({})
  const handledJobIdRef = useRef<string | null>(null)
  const pendingJobContextRef = useRef<{
    isClarification?: boolean
    useAiHistory?: boolean
    previousIds: string[]
    sourceKind: DiaryEntry['source']
  } | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!open || !dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [open])
  const [mode, setMode] = useState<FoodAnalysisMode | 'barcode'>(initialMode)
  const [textInput, setTextInput] = useState('')
  const [photoCaption, setPhotoCaption] = useState('')
  const [clarifyInput, setClarifyInput] = useState('')
  const clarifyField = useRef<HTMLInputElement>(null)
  const [lastQueryText, setLastQueryText] = useState('')
  const [capturedImage, setCapturedImage] = useState<string | null>(null)
  const [cameraActive, setCameraActive] = useState(false)
  const [cameraOpening, setCameraOpening] = useState(false)
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment')
  const [cameraError, setCameraError] = useState('')
  const [listeningTarget, setListeningTarget] = useState<'main' | 'clarify' | null>(null)
  const listening = listeningTarget !== null
  const mainListening = listeningTarget === 'main'
  const clarifyListening = listeningTarget === 'clarify'
  const [speechSupported, setSpeechSupported] = useState(false)
  const [secureContextOk, setSecureContextOk] = useState(true)
  const [barLevels, setBarLevels] = useState<number[]>(IDLE_BARS)
  const [soundActive, setSoundActive] = useState(false)
  const [hasLiveMeter, setHasLiveMeter] = useState(false)
  const [loading, setLoading] = useState(false)
  const [editingAfterResult, setEditingAfterResult] = useState(false)
  const [voiceEditedManually, setVoiceEditedManually] = useState(false)
  const [transcribingVoice, setTranscribingVoice] = useState(false)
  const [clarifying, setClarifying] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [savingDraft, setSavingDraft] = useState(false)
  const [saveError, setSaveError] = useState('')

  const [autoLog, setAutoLog] = useState(aiStatus.autoLog)
  const [mealChoice, setMealChoice] = useState<'auto' | MealType>(mealHint || 'auto')
  const [result, setResult] = useState<AnalyzeFoodResponse | null>(null)
  const [draftItems, setDraftItems] = useState<AnalyzedFoodDraft[]>([])
  const [chosenMeal, setChosenMeal] = useState<MealType>(mealHint || guessMealBySchedule(schedule))
  const [history, setHistory] = useState<HistoryTurn[]>([])
  const [autoSavedIds, setAutoSavedIds] = useState<string[]>([])
  const [manualSaved, setManualSaved] = useState(false)
  const [barcodeSaved, setBarcodeSaved] = useState(false)
  const [readingBarcode, setReadingBarcode] = useState(false)
  const [savingBarcode, setSavingBarcode] = useState(false)
  const saving = savingDraft || savingBarcode

  // Штрихкод
  const [barcodeInput, setBarcodeInput] = useState('')
  const [barcodeProduct, setBarcodeProduct] = useState<{
    code: string
    foodId?: string
    name: string
    brand: string
    stores?: string[]
    category?: string
    iconKey?: FoodItem['iconKey']
    imageUrl: string | null
    kcalPer100: number
    proteinPer100: number
    fatPer100: number
    carbsPer100: number
    fiberPer100: number
    grams: number
    fromCatalog?: boolean
    savedToCatalog?: boolean
  } | null>(null)
  const [barcodeMissingCode, setBarcodeMissingCode] = useState('')
  const [barcodeNonFood, setBarcodeNonFood] = useState<{ code: string; name: string; brand: string; source: string } | null>(null)
  const [barcodeDraftReason, setBarcodeDraftReason] = useState('')
  const [readingLabel, setReadingLabel] = useState(false)
  const labelFileRef = useRef<HTMLInputElement>(null)
  const [missingForm, setMissingForm] = useState({
    name: '',
    brand: '',
    store: '',
    kcal: '',
    prot: '',
    fat: '',
    carbs: '',
    grams: '100',
  })
  const [savingMissingBarcode, setSavingMissingBarcode] = useState(false)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const cameraPermissionRef = useRef<AbortController | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const barcodeFileRef = useRef<HTMLInputElement | null>(null)
  const barcodeReadingRef = useRef<AbortController | null>(null)
  const recognitionRef = useRef<any>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const preferServerVoiceRef = useRef(false)
  const voicePermissionRef = useRef<AbortController | null>(null)
  const voiceUploadRef = useRef<AbortController | null>(null)
  const silenceTimerRef = useRef<number | null>(null)
  const voiceMaxTimerRef = useRef<number | null>(null)
  const voiceStopTimerRef = useRef<number | null>(null)
  const voiceAbortRef = useRef(false)
  const audibleSpeechRef = useRef(false)
  const speechFinalizeRef = useRef<((forceFallback?: boolean) => void) | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const audioStreamRef = useRef<MediaStream | null>(null)
  const audioRafRef = useRef<number | null>(null)
  const speechBurstUntilRef = useRef<number>(0)
  const serverVoiceAvailable = aiStatus.voiceConfigured ?? aiStatus.configured
  const photoAvailable = aiStatus.photoConfigured ?? aiStatus.configured

  useEffect(() => {
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    const hasRecorder =
      typeof window !== 'undefined' &&
      typeof MediaRecorder !== 'undefined' &&
      Boolean(navigator.mediaDevices?.getUserMedia)
    setSpeechSupported(Boolean(SpeechRec || (hasRecorder && serverVoiceAvailable)))
    setSecureContextOk(typeof window === 'undefined' ? true : window.isSecureContext !== false)
  }, [serverVoiceAvailable])

  const stopAudioMeter = () => {
    if (audioRafRef.current) {
      cancelAnimationFrame(audioRafRef.current)
      audioRafRef.current = null
    }
    if (audioStreamRef.current) {
      for (const track of audioStreamRef.current.getTracks()) {
        track.stop()
      }
      audioStreamRef.current = null
    }
    if (audioCtxRef.current) {
      try {
        void audioCtxRef.current.close()
      } catch {
        // ignore
      }
      audioCtxRef.current = null
    }
    setHasLiveMeter(false)
    setSoundActive(false)
    setBarLevels(IDLE_BARS)
  }

  const startAudioMeter = async (
    owner: object,
    providedStream?: MediaStream,
    onAudioLevel?: (level: number, now: number) => void,
  ) => {
    if (!providedStream && !navigator.mediaDevices?.getUserMedia) return
    try {
      const stream = providedStream || await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      })
      if (recognitionRef.current !== owner && mediaRecorderRef.current !== owner) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      audioStreamRef.current = stream
      const ctx = audioCtxRef.current || openAudioContext()
      if (!ctx) return
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 64
      analyser.smoothingTimeConstant = 0.65
      source.connect(analyser)

      const bins = new Uint8Array(analyser.frequencyBinCount)
      const waveform = onAudioLevel ? ctx.createAnalyser() : null
      if (waveform) source.connect(waveform)
      const samples = waveform ? new Float32Array(waveform.fftSize) : null
      setHasLiveMeter(true)

      const tick = (time: number) => {
        analyser.getByteFrequencyData(bins)
        const now = Date.now()
        const speechBurst = now < speechBurstUntilRef.current

        let sum = 0
        const nextBars: number[] = []
        const indices = [1, 2, 3, 4, 5, 6, 8, 10, 12]
        for (let i = 0; i < indices.length; i++) {
          const val = bins[indices[i]] || 0
          sum += val
          const norm = val / 255
          const jitter = speechBurst ? 10 + Math.random() * 14 : 0
          nextBars.push(Math.round(Math.max(8, Math.min(46, 8 + norm * 38 + jitter))))
        }
        const avg = sum / indices.length
        setSoundActive(avg > 14 || speechBurst)
        setBarLevels(nextBars)
        audioRafRef.current = requestAnimationFrame(tick)
        if (ctx.state === 'running' && waveform && samples) {
          waveform.getFloatTimeDomainData(samples)
          let power = 0
          for (const sample of samples) power += sample * sample
          onAudioLevel?.(Math.sqrt(power / samples.length), time)
        }
      }
      audioRafRef.current = requestAnimationFrame(tick)
    } catch {
      // Если браузер не дал параллельный аудиопоток, остаётся анимация от SpeechRecognition
      setHasLiveMeter(false)
    }
  }

  const openAudioContext = (): AudioContext | null => {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
    if (!AudioCtx) return null
    try {
      const ctx: AudioContext = new AudioCtx()
      audioCtxRef.current = ctx
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
      return ctx
    } catch {
      return null
    }
  }

  useEffect(() => {
    analysisEpoch.current++
    draftsByMode.current = {}
    setLoading(false)
    setTranscribingVoice(false)
    setClarifying(false)
    setSaveError('')
    setTextInput(initialQuery && open ? initialQuery : '')
    setVoiceEditedManually(false)
    setPhotoCaption('')
    setClarifyInput('')
    setLastQueryText('')
    setBarcodeMissingCode('')
    setBarcodeNonFood(null)
    setReadingLabel(false)
    setBarcodeInput('')
    setBarcodeSaved(false)
    if (!open) {
      if (!activeJob || activeJob.status === 'queued' || activeJob.status === 'processing') {
        handledJobIdRef.current = null
      }
      stopCamera()
      stopListening(true)
      setCapturedImage(null)
      setResult(null)
      setDraftItems([])
      setHistory([])
      setAutoSavedIds([])
      setManualSaved(false)
      setErrorMsg('')
      setBarcodeProduct(null)
      return
    }

    if (!initialQuery && activeJob?.mode === initialMode && (activeJob.status === 'queued' || activeJob.status === 'processing' || handledJobIdRef.current !== activeJob.id)) {
      const nextMealHint = mealHint || activeJob.mealHint
      setMode(activeJob.mode)
      setMealChoice(nextMealHint || 'auto')
      setChosenMeal(nextMealHint || guessMealBySchedule(schedule))
      setAutoLog(aiStatus.autoLog)
      if (activeJob.mode === 'camera') {
        setCapturedImage(activeJob.imageBase64 || null)
        setPhotoCaption(activeJob.queryText || '')
      } else {
        setCapturedImage(null)
        setTextInput(activeJob.queryText || '')
      }
      setLastQueryText(activeJob.queryText || '')
      setResult(null)
      setDraftItems([])
      setHistory([])
      setAutoSavedIds([])
      setManualSaved(false)
      setErrorMsg('')
      if (activeJob.status === 'queued' || activeJob.status === 'processing') {
        setLoading(true)
      }
      return
    }

    handledJobIdRef.current = null
    setMode(initialMode)
    setMealChoice(mealHint || 'auto')
    setChosenMeal(mealHint || guessMealBySchedule(schedule))
    setAutoLog(aiStatus.autoLog)
    setCapturedImage(null)
    setResult(null)
    setDraftItems([])
    setHistory([])
    setAutoSavedIds([])
    setManualSaved(false)
    setErrorMsg('')

    if (initialQuery) {
      void runAnalysis({ text: initialQuery, textSource: 'text' })
    } else if (autoStartVoice && initialMode === 'voice' && !getMaxLaunchData()) {
      const timer = window.setTimeout(() => {
        startVoiceDictation('main')
      }, 120)
      return () => window.clearTimeout(timer)
    }
  }, [open, initialMode, mealHint, initialQuery, autoStartVoice])

  useLayoutEffect(() => {
    if (mainListening && voiceInputRef.current) {
      voiceInputRef.current.scrollTop = voiceInputRef.current.scrollHeight
    }
  }, [textInput, mainListening])

  useEffect(() => {
    return () => {
      analysisEpoch.current++
      stopCamera()
      stopListening(true)
    }
  }, [])

  useEffect(() => {
    if (open && (mode === 'barcode' || (mode === 'camera' && photoAvailable && !capturedImage))) {
      void startCamera()
    } else {
      stopCamera()
    }
    return () => stopCamera()
  }, [open, mode, initialMode, facingMode, capturedImage, photoAvailable])

  const stopCamera = () => {
    cameraEpoch.current++
    cameraPermissionRef.current?.abort()
    cameraPermissionRef.current = null
    barcodeReadingRef.current?.abort()
    barcodeReadingRef.current = null
    setReadingBarcode(false)
    const video = videoRef.current
    if (video?.srcObject) {
      video.pause()
      video.srcObject = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop()
      }
      streamRef.current = null
    }
    setCameraActive(false)
    setCameraOpening(false)
  }

  const applyCameraAutoFocus = async (stream: MediaStream | null, pulseSingleShot = false) => {
    const track = stream?.getVideoTracks?.()[0]
    if (!track || typeof track.applyConstraints !== 'function') return
    try {
      const caps = typeof track.getCapabilities === 'function'
        ? (track.getCapabilities() as { focusMode?: string[] })
        : undefined
      const modes = Array.isArray(caps?.focusMode) ? caps.focusMode : []
      if (pulseSingleShot && modes.includes('single-shot')) {
        await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' } as MediaTrackConstraintSet] })
      }
      if (modes.includes('continuous')) {
        await track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] })
      }
    } catch {
      // Устройство может не поддерживать ручное управление фокусом
    }
  }

  const refocusCamera = () => {
    if (!cameraActive || !streamRef.current) return
    void applyCameraAutoFocus(streamRef.current, true)
  }

  const startCamera = async () => {
    setCameraError('')
    if (!secureContextOk) {
      setCameraError('Живая камера доступна только по защищённому HTTPS-соединению — нажмите «Выбрать фото», чтобы загрузить снимок.')
      return
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('Камера недоступна в этом окне — выберите фото из файла или телефона.')
      return
    }
    stopCamera()
    const request = cameraEpoch.current
    const permission = new AbortController()
    cameraPermissionRef.current = permission
    setCameraOpening(true)
    try {
      await requestMaxCameraAccess(permission.signal)
      permission.signal.throwIfAborted()
      const isBarcodeMode = mode === 'barcode'
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: isBarcodeMode ? { ideal: 'environment' } : facingMode,
          width: { ideal: isBarcodeMode ? 1920 : 1280 },
          height: { ideal: isBarcodeMode ? 1080 : 960 },
        },
        audio: false,
      })
      const video = videoRef.current
      if (request !== cameraEpoch.current || !video) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      streamRef.current = stream
      video.srcObject = stream
      await video.play()
      void applyCameraAutoFocus(stream)
      if (request === cameraEpoch.current) setCameraActive(true)
    } catch (error) {
      if (request !== cameraEpoch.current) return
      stopCamera()
      setCameraError(error instanceof Error && !(error instanceof DOMException)
        ? error.message
        : 'Камера недоступна. Проверьте разрешение на камеру или выберите снимок.')
    } finally {
      if (request === cameraEpoch.current) {
        cameraPermissionRef.current = null
        setCameraOpening(false)
      }
    }
  }

  const clearVoiceSilenceTimer = () => {
    if (silenceTimerRef.current !== null) {
      window.clearTimeout(silenceTimerRef.current)
      silenceTimerRef.current = null
    }
    if (voiceMaxTimerRef.current !== null) {
      window.clearTimeout(voiceMaxTimerRef.current)
      voiceMaxTimerRef.current = null
    }
  }

  const stopListening = (abort = false) => {
    voicePermissionRef.current?.abort()
    voicePermissionRef.current = null
    if (voiceStopTimerRef.current !== null) {
      window.clearTimeout(voiceStopTimerRef.current)
      voiceStopTimerRef.current = null
    }
    if (abort) {
      voiceUploadRef.current?.abort()
      voiceUploadRef.current = null
      setTranscribingVoice(false)
    }
    clearVoiceSilenceTimer()
    voiceAbortRef.current = abort
    try {
      const recorder = mediaRecorderRef.current
      if (recorder) {
        if (abort) mediaRecorderRef.current = null
        if (recorder.state !== 'inactive') {
          recorder.stop()
          if (!abort) {
            voiceStopTimerRef.current = window.setTimeout(() => {
              if (mediaRecorderRef.current !== recorder) return
              stopListening(true)
              setErrorMsg('MAX не завершил запись. Попробуйте ещё раз или введите блюдо текстом.')
            }, 2000)
            return
          }
        } else if (!abort) {
          return
        }
      }
      const recognition = recognitionRef.current
      if (abort) {
        recognitionRef.current = null
        speechFinalizeRef.current = null
        recognition?.abort()
      } else if (recognition) {
        setListeningTarget(null)
        stopAudioMeter()
        recognition.stop()
        voiceStopTimerRef.current = window.setTimeout(() => {
          if (recognitionRef.current === recognition) {
            speechFinalizeRef.current?.(true)
          }
        }, 450)
        return
      }
    } catch {
      recognitionRef.current = null
      speechFinalizeRef.current = null
      mediaRecorderRef.current = null
    }
    setListeningTarget(null)
    stopAudioMeter()
  }

  const startVoiceDictation = async (target: 'main' | 'clarify') => {
    if (!secureContextOk) {
      setErrorMsg('Голосовой ввод через микрофон работает только по HTTPS. Введите блюдо текстом в строку ниже.')
      return
    }
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    const hasRecorder = typeof MediaRecorder !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia)
    const inMax = Boolean(getMaxLaunchData())
    const useServerAudioRecorder = Boolean(
      serverVoiceAvailable && hasRecorder && (inMax || !SpeechRec || preferServerVoiceRef.current),
    )
    if (!SpeechRec && !useServerAudioRecorder) {
      setErrorMsg('Голосовой ввод поддерживается в Chrome, Edge, Safari и MAX. Можно просто написать текстом.')
      return
    }
    if (recognitionRef.current && !listening) {
      stopListening(true)
    }
    if (listening || voicePermissionRef.current || recognitionRef.current || mediaRecorderRef.current) {
      stopListening(false)
      return
    }
    if (transcribingVoice) return
    setErrorMsg('')
    voiceAbortRef.current = false
    if (target === 'main') setVoiceEditedManually(false)
    setListeningTarget(target)

    // Активируем Web Audio по нажатию, до запроса разрешения в MAX.
    if (useServerAudioRecorder) openAudioContext()

    let stream: MediaStream | undefined
    if (inMax || useServerAudioRecorder) {
      const permission = new AbortController()
      voicePermissionRef.current = permission
      try {
        if (inMax) {
          await requestMaxMicrophoneAccess(permission.signal)
          permission.signal.throwIfAborted()
        }
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('В этом окне микрофон недоступен. Введите блюдо текстом.')
        }
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true },
          video: false,
        })
        if (permission.signal.aborted) {
          for (const track of stream.getTracks()) track.stop()
          return
        }
      } catch (error) {
        if (!permission.signal.aborted) {
          setListeningTarget(null)
          stopAudioMeter()
          setErrorMsg(error instanceof DOMException
            ? error.name === 'NotFoundError'
              ? 'Микрофон не найден. Подключите микрофон или введите блюдо текстом.'
              : 'Браузер или устройство не дали доступ к микрофону. Проверьте разрешения MAX и браузера либо введите блюдо текстом.'
            : error instanceof Error ? error.message : 'Не удалось открыть микрофон. Введите блюдо текстом.')
        }
        return
      } finally {
        if (voicePermissionRef.current === permission) voicePermissionRef.current = null
      }
    }

    const scheduleSilenceStop = (ms: number) => {
      if (silenceTimerRef.current !== null) {
        window.clearTimeout(silenceTimerRef.current)
      }
      silenceTimerRef.current = window.setTimeout(() => {
        stopListening(false)
      }, ms)
    }

    const acceptTranscript = (spoken: string) => {
      if (target === 'main') {
        setTextInput(spoken)
        void runAnalysis({ text: spoken, textSource: 'voice' })
      } else {
        setClarifyInput(spoken)
        void handleClarifySubmit(spoken)
      }
    }

    if (useServerAudioRecorder && stream) {
      const activeStream = stream
      const preferredMimes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
      const chosenMime = preferredMimes.find((mime) => {
        try {
          return typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(mime)
        } catch {
          return false
        }
      })
      let recorder: MediaRecorder
      try {
        recorder = chosenMime ? new MediaRecorder(activeStream, { mimeType: chosenMime }) : new MediaRecorder(activeStream)
      } catch {
        for (const track of activeStream.getTracks()) track.stop()
        setListeningTarget(null)
        stopAudioMeter()
        setErrorMsg('Не удалось запустить запись голоса в этом окне. Введите блюдо текстом.')
        return
      }

      const chunks: Blob[] = []
      const recordEpoch = analysisEpoch.current
      mediaRecorderRef.current = recorder

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data)
      }
      recorder.onerror = () => {
        if (mediaRecorderRef.current !== recorder) return
        if (voiceStopTimerRef.current !== null) window.clearTimeout(voiceStopTimerRef.current)
        voiceStopTimerRef.current = null
        mediaRecorderRef.current = null
        clearVoiceSilenceTimer()
        setListeningTarget(null)
        stopAudioMeter()
        for (const track of activeStream.getTracks()) track.stop()
        setErrorMsg('Не удалось записать голос. Попробуйте ещё раз или введите блюдо текстом.')
      }
      recorder.onstop = async () => {
        for (const track of activeStream.getTracks()) track.stop()
        if (mediaRecorderRef.current !== recorder) return
        if (voiceStopTimerRef.current !== null) window.clearTimeout(voiceStopTimerRef.current)
        voiceStopTimerRef.current = null
        mediaRecorderRef.current = null
        clearVoiceSilenceTimer()
        setListeningTarget(null)
        stopAudioMeter()
        if (voiceAbortRef.current || recordEpoch !== analysisEpoch.current) return
        const blob = new Blob(chunks, { type: recorder.mimeType || chosenMime || 'audio/webm' })
        if (blob.size < 400) {
          setErrorMsg('Не удалось расслышать фразу. Попробуйте сказать ближе к микрофону или введите текстом.')
          return
        }
        setTranscribingVoice(true)
        setErrorMsg('')
        const upload = new AbortController()
        voiceUploadRef.current = upload
        const timeout = window.setTimeout(() => upload.abort(new Error('Распознавание речи заняло слишком много времени. Повторите короткую фразу или введите блюдо текстом.')), 36000)
        try {
          const encoded = await encodeAudioBlobForTranscribe(blob, aiStatus.voiceAcceptsRecordedFormat === true)
          if (voiceUploadRef.current !== upload || recordEpoch !== analysisEpoch.current) return
          if (upload.signal.aborted) throw upload.signal.reason
          const { text } = await api.transcribeAudio(encoded, upload.signal)
          if (voiceUploadRef.current !== upload || recordEpoch !== analysisEpoch.current) return
          const spoken = (text || '').trim()
          if (!spoken) {
            setErrorMsg('Не удалось расслышать фразу. Попробуйте сказать ближе к микрофону или введите текстом.')
            return
          }
          acceptTranscript(spoken)
        } catch (err) {
          if (voiceUploadRef.current !== upload || recordEpoch !== analysisEpoch.current) return
          const cause = upload.signal.aborted ? upload.signal.reason : err
          const raw = cause instanceof Error ? cause.message : ''
          setErrorMsg(raw || 'Не удалось расшифровать голос. Попробуйте ещё раз или введите блюдо текстом.')
        } finally {
          window.clearTimeout(timeout)
          if (voiceUploadRef.current === upload) {
            voiceUploadRef.current = null
            setTranscribingVoice(false)
          }
        }
      }

      voiceMaxTimerRef.current = window.setTimeout(() => {
        stopListening(false)
      }, 22000)

      const pauseDetected = createSpeechPauseDetector()
      void startAudioMeter(recorder, stream, (level, now) => {
        if (mediaRecorderRef.current === recorder && recorder.state === 'recording' && pauseDetected(level, now)) {
          stopListening(false)
        }
      })

      try {
        recorder.start(250)
      } catch {
        mediaRecorderRef.current = null
        clearVoiceSilenceTimer()
        setListeningTarget(null)
        stopAudioMeter()
        for (const track of stream.getTracks()) track.stop()
        setErrorMsg('Не удалось начать запись голоса. Введите блюдо текстом.')
      }
      return
    }

    // Если открывали тестовый поток для проверки разрешения MAX, освобождаем микрофон перед SpeechRecognition
    if (stream) {
      for (const track of stream.getTracks()) track.stop()
      stream = undefined
    }

    const isMobileUa = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '')
    const rec = new SpeechRec()
    rec.lang = 'ru-RU'
    rec.interimResults = true
    rec.continuous = !isMobileUa
    recognitionRef.current = rec
    audibleSpeechRef.current = false
    if (!isMobileUa) {
      void startAudioMeter(rec, undefined, (level) => {
        if (level > 0.015) audibleSpeechRef.current = true
      })
    }

    // Ждём до 8 секунд до первой фразы, чтобы пользователь успел собраться с мыслями
    scheduleSilenceStop(8000)

    let latestTranscript = ''
    let hadError = false
    const finalizeRecognition = (forceTimeout = false, errorCode?: string) => {
      if (recognitionRef.current !== rec) return
      recognitionRef.current = null
      speechFinalizeRef.current = null
      if (voiceStopTimerRef.current !== null) {
        window.clearTimeout(voiceStopTimerRef.current)
        voiceStopTimerRef.current = null
      }
      clearVoiceSilenceTimer()
      setListeningTarget(null)
      stopAudioMeter()
      if (forceTimeout) {
        try {
          rec.abort()
        } catch {
          // ignore
        }
      }
      if (voiceAbortRef.current) return
      const spoken = latestTranscript.trim()
      if (spoken) {
        acceptTranscript(spoken)
        return
      }
      const canFallbackToRecorder = Boolean(
        serverVoiceAvailable && hasRecorder && !preferServerVoiceRef.current &&
        (audibleSpeechRef.current || forceTimeout || errorCode === 'network' || errorCode === 'service-not-allowed'),
      )
      if (canFallbackToRecorder) {
        preferServerVoiceRef.current = true
        if (errorCode === 'network' || errorCode === 'service-not-allowed') {
          void startVoiceDictation(target)
          return
        }
        setErrorMsg('Браузер не распознал речь — переключили на встроенную запись. Нажмите микрофон ещё раз или введите текстом.')
        return
      }
      if (errorCode === 'not-allowed' || errorCode === 'service-not-allowed') {
        setErrorMsg('Клиент не разрешил диктовку. Проверьте доступ к микрофону в браузере или MAX либо введите блюдо текстом.')
      } else if (errorCode === 'audio-capture' || errorCode === 'network') {
        setErrorMsg('Не удалось запустить распознавание речи. Проверьте микрофон и соединение либо введите блюдо текстом.')
      } else if (!hadError || errorCode === 'no-speech') {
        setErrorMsg('Не удалось расслышать фразу. Попробуйте сказать ближе к микрофону или введите текстом.')
      }
    }
    speechFinalizeRef.current = (forceTimeout = false) => finalizeRecognition(forceTimeout)

    rec.onresult = (event: any) => {
      if (recognitionRef.current !== rec) return
      speechBurstUntilRef.current = Date.now() + 550
      setSoundActive(true)
      let nextFinal = ''
      let lastPiece = ''
      let interim = ''
      for (let i = 0; i < event.results.length; i++) {
        const res = event.results[i]
        const piece = String(res[0]?.transcript || '').trim()
        if (!piece) continue
        if (res.isFinal) {
          if (piece.toLowerCase() !== lastPiece.toLowerCase()) {
            nextFinal = piece.toLowerCase().startsWith(nextFinal.toLowerCase()) && nextFinal
              ? piece
              : nextFinal
                ? `${nextFinal} ${piece}`
                : piece
            lastPiece = piece
          }
        } else {
          interim = interim ? `${interim} ${piece}` : piece
        }
      }
      const combined = [nextFinal, interim].filter(Boolean).join(' ').trim()
      if (combined) {
        scheduleSilenceStop(SPEECH_PAUSE_MS)
        latestTranscript = combined
        if (target === 'main') setTextInput(combined)
        else setClarifyInput(combined)
      }
    }
    rec.onerror = (event: { error: string }) => {
      if (recognitionRef.current !== rec) return
      hadError = true
      finalizeRecognition(false, event.error)
    }
    rec.onend = () => {
      finalizeRecognition(false)
    }
    try {
      rec.start()
    } catch {
      recognitionRef.current = null
      speechFinalizeRef.current = null
      clearVoiceSilenceTimer()
      setListeningTarget(null)
      stopAudioMeter()
      setErrorMsg('Не удалось начать голосовой ввод в этом окне. Введите блюдо текстом.')
    }
  }

  const persistAutoLogIfReady = async (
    response: AnalyzeFoodResponse,
    sourceKind: DiaryEntry['source'],
    imageThumb: string | null,
    previousIds: string[],
    epoch: number,
  ) => {
    if (initialMode === 'text' || !autoLog || !canAutoLogFood(response, profile, aiStatus.autoLogConfidence || 0.7)) return

    const created = await onSaveItems(
      response.items.map((item) => ({
        date: selectedDate,
        mealType: response.mealType,
        foodId: item.foodId || null,
        name: item.name,
        category: item.category,
        iconKey: item.iconKey,
        imageDataUrl: item.imageUrl || imageThumb,
        grams: item.grams,
        kcalPer100: item.kcalPer100,
        proteinPer100: item.proteinPer100,
        fatPer100: item.fatPer100,
        carbsPer100: item.carbsPer100,
        fiberPer100: item.fiberPer100,
        source: sourceKind,
        confidence: item.confidence,
        note: item.portionNote || response.summary,
      })),
      previousIds,
    )
    if (epoch !== analysisEpoch.current) return
    setAutoSavedIds(created.map((c) => c.id))
    setManualSaved(true)
    if (activeJob && (activeJob.status === 'completed' || activeJob.status === 'failed')) {
      void onDismissJob?.(activeJob.id)
    }
    onNotify?.(`Записано в «${MEAL_LABELS[response.mealType]}» (${response.items.length} поз.)`)
  }

  const applyAnalysisResponse = async (
    rawResponse: AnalyzeFoodResponse,
    ctx: {
      queryText: string
      imageToSend?: string
      isClarification?: boolean
      useAiHistory?: boolean
      sourceKind: DiaryEntry['source']
      previousIds: string[]
      epoch: number
    },
  ) => {
    if (ctx.epoch !== analysisEpoch.current) return
    const response = mealChoice !== 'auto'
      ? { ...rawResponse, mealType: mealChoice }
      : rawResponse
    const respWithTotals = response as AnalyzeFoodResponse & { catalogTotal?: number; communityCount?: number }
    if (respWithTotals.catalogTotal !== undefined) {
      onCatalogUpdated?.(respWithTotals.catalogTotal, respWithTotals.communityCount)
    }

    const historyItems = [
      ...response.items.map((item) => `${item.name}, ${item.grams} г`),
      ...(response.unresolvedItems ?? []).map(({ name, location }) =>
        `Требует уточнения: ${name}${location ? ` (${location})` : ''}`),
    ]
    const nextHistory: HistoryTurn[] = [
      ...(ctx.isClarification && ctx.useAiHistory ? history : []),
      {
        role: 'user',
        text: ctx.queryText || 'Фото блюда',
        imageBase64: !ctx.isClarification ? ctx.imageToSend : undefined,
      },
      { role: 'assistant', text: historyItems.join('; ') || response.clarificationQuestion },
    ]

    setHistory(nextHistory)
    setResult(response)
    setDraftItems(response.items)
    setChosenMeal(response.mealType)

    await persistAutoLogIfReady(response, ctx.sourceKind, ctx.imageToSend || null, ctx.previousIds, ctx.epoch)
  }

  useEffect(() => {
    if (!open || !activeJob || (activeJob.mode !== mode && !pendingJobContextRef.current)) return
    if (activeJob.status === 'queued' || activeJob.status === 'processing') {
      if (mode === activeJob.mode) setLoading(true)
      return
    }
    if (handledJobIdRef.current === activeJob.id) return
    handledJobIdRef.current = activeJob.id
    const pending = pendingJobContextRef.current
    pendingJobContextRef.current = null
    setLoading(false)
    setTranscribingVoice(false)
    setClarifying(false)

    if (activeJob.status === 'completed' && activeJob.result) {
      setMode(activeJob.mode)
      if (activeJob.mode === 'camera' && activeJob.imageBase64) {
        setCapturedImage((prev) => prev || activeJob.imageBase64 || null)
      }
      void applyAnalysisResponse(activeJob.result, {
        queryText: activeJob.queryText || '',
        imageToSend: activeJob.imageBase64 || undefined,
        isClarification: pending?.isClarification,
        useAiHistory: pending?.useAiHistory ?? true,
        sourceKind: pending?.sourceKind ?? activeJob.mode,
        previousIds: pending?.previousIds ?? [],
        epoch: analysisEpoch.current,
      })
      return
    }

    if (activeJob.status === 'failed') {
      setMode(activeJob.mode)
      if (activeJob.mode === 'camera' && activeJob.imageBase64) {
        setCapturedImage((prev) => prev || activeJob.imageBase64 || null)
      }
      setErrorMsg(activeJob.errorMessage || 'Ассистент сейчас временно недоступен, повторите попытку чуть позже.')
    }
  }, [open, activeJob, mode])

  const runAnalysis = async (opts: {
    text?: string
    image?: string
    isClarification?: boolean
    forceAi?: boolean
    catalogOnly?: boolean
    textSource?: 'text' | 'voice'
  }) => {
    if (saving) return
    const queryText = (opts.text || '').trim()
    const imageToSend = opts.image
    if (!queryText && !imageToSend) {
      setErrorMsg('Сделайте фото или скажите/напишите, что вы съели.')
      return
    }

    const epoch = ++analysisEpoch.current
    const explicitMeal = mealChoice !== 'auto' ? mealChoice : mealHint
    const currentNow = new Date()
    const localMinutes = currentNow.getHours() * 60 + currentNow.getMinutes()
    const sourceKind: DiaryEntry['source'] = imageToSend ? 'camera' : opts.textSource ?? (mode === 'voice' ? 'voice' : 'text')

    const continueAi = opts.isClarification && result && aiStatus.configured
    const useAi = !opts.catalogOnly && Boolean(opts.forceAi || continueAi || (photoAvailable && imageToSend))
    if (!opts.isClarification || !useAi) {
      setLastQueryText(queryText)
    }

    const baseDrafts = opts.isClarification ? draftItems : []
    const liveSummary = baseDrafts.length > 0
      ? `Текущий состав в карточках: ${baseDrafts.map((it) => `${it.name}, ${it.grams} г`).join('; ')}`
      : ''
    const effectiveHistory: HistoryTurn[] = opts.isClarification
      ? [
          ...history.slice(-4),
          ...(liveSummary ? [{ role: 'assistant' as const, text: liveSummary }] : []),
        ]
      : []

    const trySwapAlternativeFromText = (): AnalyzeFoodResponse | null => {
      if (!opts.isClarification || imageToSend || baseDrafts.length === 0) return null
      if (/^(?:с|со|и|плюс|добав\S*|ещ[её])\s+/i.test(queryText)) return null
      const normText = queryText.toLowerCase().replace(/ё/g, 'е').replace(/^(?:из|на|в|по)\s+/i, '').trim()
      const gramOverrideMatch = normText.match(/(\d+(?:[.,]\d+)?)\s*(?:г|гр|грамм\S*|мл)(?=\s|$)/i)
      const cleanedWords = normText
        .replace(/\d+(?:[.,]\d+)?\s*(?:г|гр|грамм\S*|мл)\b/gi, ' ')
        .replace(/[^a-zа-я0-9\s-]/gi, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3)
      if (cleanedWords.length === 0) return null

      let swappedIdx = -1
      let chosenAlt: FoodAlternativeOption | null = null
      let bestAltScore = 0
      baseDrafts.forEach((draft, idx) => {
        if (!draft.alternatives || draft.alternatives.length < 2) return
        for (const alt of draft.alternatives) {
          if (alt.foodId && alt.foodId === draft.foodId) continue
          const hay = `${alt.name} ${alt.label}`.toLowerCase().replace(/ё/g, 'е')
          const hits = cleanedWords.filter((w) => {
            const stem = w.length > 4 ? w.slice(0, -1) : w
            return hay.includes(stem)
          })
          if (hits.length === cleanedWords.length) {
            const score = (draft.foodId?.startsWith('meat-generic') ? 100 : 0) + hits.length * 10 - hay.length * 0.05
            if (score > bestAltScore) {
              bestAltScore = score
              swappedIdx = idx
              chosenAlt = alt
            }
          }
        }
      })
      if (swappedIdx === -1 || !chosenAlt) return null

      const alt = chosenAlt as FoodAlternativeOption
      const updated = baseDrafts.map((item, i) => {
        if (i !== swappedIdx) return item
        const grams = gramOverrideMatch
          ? Math.max(1, Math.round(Number(gramOverrideMatch[1].replace(',', '.'))))
          : item.grams || alt.defaultGrams || 100
        const f = grams / 100
        return {
          ...item,
          foodId: alt.foodId,
          name: alt.name,
          category: alt.category,
          iconKey: alt.iconKey,
          imageUrl: alt.imageUrl ?? null,
          brand: alt.brand,
          stores: alt.stores,
          estimateSource: undefined,
          nutritionReference: alt.nutritionReference,
          isNewReference: Boolean(alt.nutritionReference && !allFoods.some((food) => food.id === alt.foodId)),
          kcalPer100: alt.kcalPer100,
          proteinPer100: alt.proteinPer100,
          fatPer100: alt.fatPer100,
          carbsPer100: alt.carbsPer100,
          fiberPer100: alt.fiberPer100,
          kcal: Math.round(alt.kcalPer100 * f),
          protein: Math.round(alt.proteinPer100 * f * 10) / 10,
          fat: Math.round(alt.fatPer100 * f * 10) / 10,
          carbs: Math.round(alt.carbsPer100 * f * 10) / 10,
          fiber: Math.round(alt.fiberPer100 * f * 10) / 10,
          confidence: 0.94,
          portionNote: 'Заменено по вашему уточнению',
        }
      })
      return {
        mealType: chosenMeal,
        confidence: 0.94,
        needsClarification: false,
        clarificationQuestion: '',
        summary: 'Уточнённая позиция заменена на вариант из каталога.',
        items: updated,
        unresolvedItems: [],
        allSegmentsMatched: true,
      }
    }

    const resolveLocalClarify = async (): Promise<AnalyzeFoodResponse> => {
      const strippedAdd = queryText.replace(/^(?:с|со|и|плюс|добав\S*|ещ[её])\s+/i, '').trim()
      const hasFriedInDrafts = baseDrafts.some((it) => /жарен/i.test(it.name))
      const hasMethodInQuery = /(?:жарен|вар[её]н|отвар|туш[её]н|запеч|печ[её]н|гриль|паров|сыр|свеж)/i.test(strippedAdd)
      const candidates =
        opts.isClarification && hasFriedInDrafts && !hasMethodInQuery && strippedAdd.length >= 3
          ? [`${strippedAdd} жареная`, strippedAdd]
          : [queryText]
      const matchCatalog = async (candidateQuery: string) => {
        try {
          return await api.matchTextCatalog(candidateQuery, explicitMeal)
        } catch {
          return analyzeTextLocally(candidateQuery, allFoods, explicitMeal, schedule)
        }
      }
      for (const candidateQuery of candidates) {
        if (candidateQuery === queryText) continue
        const hit = await matchCatalog(candidateQuery)
        if (hit.allSegmentsMatched && hit.items.length > 0) return hit
      }
      return matchCatalog(queryText)
    }

    const mergeClarifyIntoDrafts = (localRes: AnalyzeFoodResponse): AnalyzeFoodResponse => {
      if (!opts.isClarification || baseDrafts.length === 0) return localRes
      if (localRes.items.length === 0) {
        return {
          ...localRes,
          items: baseDrafts,
          needsClarification: true,
        }
      }
      const merged = [...baseDrafts]
      for (const nextItem of localRes.items) {
        const existingIdx = merged.findIndex(
          (cur) =>
            (nextItem.foodId && cur.foodId === nextItem.foodId) ||
            cur.name.toLowerCase() === nextItem.name.toLowerCase(),
        )
        if (existingIdx !== -1) merged[existingIdx] = nextItem
        else merged.push(nextItem)
      }
      return {
        ...localRes,
        items: merged,
        allSegmentsMatched: localRes.allSegmentsMatched && merged.length > 0,
      }
    }

    const sameDraft = opts.isClarification || opts.forceAi || Boolean(result && (
      imageToSend ? imageToSend === capturedImage : queryText === lastQueryText
    ))
    const isRefining = Boolean((opts.isClarification || opts.forceAi) && result)
    const previousIds = sameDraft ? autoSavedIds : []
    if (!sameDraft) setAutoSavedIds([])
    if (activeJob && (activeJob.status === 'completed' || activeJob.status === 'failed')) {
      void onDismissJob?.(activeJob.id)
    }
    setClarifying(isRefining)
    setLoading(true)
    setErrorMsg('')
    setSaveError('')
    setManualSaved(false)

    let startedBackgroundJob = false
    try {
      const sugar = opts.isClarification ? allFoods.find((food) => food.id === 'des-sugar') : undefined
      const sugarUpdated = sugar ? updateTeaSugarFromText(queryText, baseDrafts, sugar) : undefined
      let response: AnalyzeFoodResponse | null = sugarUpdated && result
        ? { ...result, mealType: chosenMeal, items: sugarUpdated, summary: 'Количество сахара обновлено.' }
        : trySwapAlternativeFromText()

      const requestAssistantAnalysis = async (): Promise<AnalyzeFoodResponse | null> => {
        const { job } = await api.startAiFoodJob({
          mode: imageToSend ? 'camera' : mode === 'text' ? 'text' : 'voice',
          imageBase64: imageToSend,
          text: queryText,
          history: effectiveHistory,
          currentItems: baseDrafts.length > 0
            ? baseDrafts.map((it) => ({
                foodId: it.foodId,
                name: it.name,
                grams: it.grams,
                kcalPer100: it.kcalPer100,
                proteinPer100: it.proteinPer100,
                fatPer100: it.fatPer100,
                carbsPer100: it.carbsPer100,
              }))
            : undefined,
          mealHint: explicitMeal,
          localHour: currentNow.getHours(),
          localMinutes,
        })
        if (job.status === 'queued' || job.status === 'processing') {
          startedBackgroundJob = true
          handledJobIdRef.current = null
          pendingJobContextRef.current = {
            isClarification: opts.isClarification,
            useAiHistory: useAi,
            previousIds,
            sourceKind,
          }
          onJobUpdated?.({ ...job, imageBase64: imageToSend || job.imageBase64 || null })
          return null
        }
        if (epoch !== analysisEpoch.current) return null
        if (job.status === 'completed' && job.result) {
          handledJobIdRef.current = job.id
          onJobUpdated?.({ ...job, imageBase64: imageToSend || job.imageBase64 || null })
          return job.result
        }
        handledJobIdRef.current = job.id
        onJobUpdated?.(null)
        throw new Error(job.errorMessage || 'Ассистент сейчас временно недоступен, повторите попытку чуть позже.')
      }

      if (!response && useAi) {
        try {
          response = await requestAssistantAnalysis()
          if (startedBackgroundJob) return
        } catch (aiErr) {
          if (opts.forceAi && !opts.isClarification && !imageToSend && result && queryText === lastQueryText) {
            throw aiErr
          }
          if (queryText) {
            const localRes = await resolveLocalClarify()
            const resolvedLocal = mergeClarifyIntoDrafts(localRes)
            response = {
              ...resolvedLocal,
              needsClarification: true,
              clarificationQuestion: resolvedLocal.allSegmentsMatched
                ? imageToSend
                  ? 'Фото не удалось распознать. Проверьте блюда и порции, подобранные по подписи.'
                  : 'Ассистент сейчас временно недоступен. Проверьте блюда и порции, подобранные по базе, перед сохранением.'
                : 'Ассистент сейчас временно недоступен, повторите попытку чуть позже или уточните состав вручную.',
            }
          } else {
            throw aiErr
          }
        }
      } else if (!response) {
        if (imageToSend && !queryText) {
          throw new Error(
            'Ассистент «Диетика» на данный момент ограничен в работе. Повторите попытку позже или введите название блюда вручную, чтобы подобрать данные из базы.',
          )
        }
        const localRes = await resolveLocalClarify()
        response = mergeClarifyIntoDrafts(localRes)
        if (imageToSend) {
          response.needsClarification = true
          if (response.allSegmentsMatched) {
            response.clarificationQuestion = 'Распознавание фото недоступно. Проверьте блюда и порции, подобранные по подписи.'
          }
        } else if (queryText && aiStatus.configured && !opts.catalogOnly && !response.allSegmentsMatched && response.items.length === 0) {
          try {
            const aiResponse = await requestAssistantAnalysis()
            if (startedBackgroundJob) return
            if (aiResponse) response = aiResponse
          } catch (aiErr) {
            const reason = aiErr instanceof Error
              ? aiErr.message
              : 'Ассистент сейчас временно недоступен, повторите попытку чуть позже.'
            response = {
              ...response,
              needsClarification: true,
              clarificationQuestion: response.items.length > 0
                ? `${reason} Найденные в каталоге продукты доступны для проверки.`
                : reason,
            }
          }
        }
      }

      if (!response || epoch !== analysisEpoch.current) return
      await applyAnalysisResponse(response, {
        queryText,
        imageToSend,
        isClarification: opts.isClarification,
        useAiHistory: useAi,
        sourceKind,
        previousIds,
        epoch,
      })
    } catch (err) {
      if (epoch !== analysisEpoch.current) return
      const rawMsg = err instanceof Error ? err.message : ''
      const friendlyMsg = /failed to fetch|load failed|networkerror|network request failed/i.test(rawMsg)
        ? 'Нет связи с сервером. Проверьте интернет и повторите попытку.'
        : /aborted|timeout|таймаут|превышено время|не ответил вовремя|не успел ответить вовремя|перегружен|rate/i.test(rawMsg)
          ? 'Ассистент сейчас временно недоступен, повторите попытку чуть позже.'
          : rawMsg || 'Ассистент сейчас временно недоступен, повторите попытку чуть позже.'
      setErrorMsg(friendlyMsg)
    } finally {
      if (epoch === analysisEpoch.current && !startedBackgroundJob) {
        setLoading(false)
        setClarifying(false)
      }
    }
  }

  const handleClarifySubmit = async (forcedText?: string) => {
    const txt = (forcedText ?? clarifyInput).trim()
    if (!txt) return
    setClarifyInput('')
    await runAnalysis({
      text: txt,
      image: mode === 'camera' ? capturedImage || undefined : undefined,
      isClarification: true,
    })
  }

  const submitVoiceText = () => {
    if (loading || mainListening || transcribingVoice || !textInput.trim()) return
    setVoiceEditedManually(false)
    void runAnalysis({ text: textInput })
  }

  const clarifyProduct = (name: string, location?: string) => {
    setClarifyInput(`${name}${location ? ` (${location})` : ''} — `)
    clarifyField.current?.focus()
  }

  const handleTakeShot = () => {
    if (!videoRef.current) return
    const dataUrl = compressImageDataUrl(videoRef.current)
    if (!dataUrl) return
    setCapturedImage(dataUrl)
    stopCamera()
    void runAnalysis({ image: dataUrl, text: photoCaption })
  }

  const handleFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.currentTarget.files?.[0]
    if (!file) return
    e.currentTarget.value = ''
    const request = ++analysisEpoch.current
    try {
      const dataUrl = await fileToCompressedDataUrl(file)
      if (request !== analysisEpoch.current) return
      setCapturedImage(dataUrl)
      stopCamera()
      void runAnalysis({ image: dataUrl, text: photoCaption })
    } catch (err) {
      if (request !== analysisEpoch.current) return
      setErrorMsg(err instanceof Error ? err.message : 'Не удалось загрузить фото')
    }
  }

  const handleBarcodeLookup = async (codeOverride?: string) => {
    const code = getProductCode((codeOverride ?? barcodeInput).replace(/[\s-]/g, ''))
    if (!code) {
      setErrorMsg('Введите номер штрихкода с упаковки (8, 12, 13 или 14 цифр).')
      return
    }
    const request = ++analysisEpoch.current
    stopCamera()
    setBarcodeInput(code)
    setBarcodeSaved(false)
    setBarcodeProduct(null)
    setSaveError('')
    setBarcodeMissingCode('')
    setReadingLabel(false)
    setBarcodeNonFood(null)
    setLoading(true)
    setErrorMsg('')
    try {
      const res = await api.lookupBarcode(code)
      if (request !== analysisEpoch.current) return
      if (res.nonFood) {
        setBarcodeNonFood(res.nonFood)
        return
      }
      const { product } = res
      if (!product) {
        openBarcodeDraft(code, 'В каталоге есть неполная карточка. Дополните данные с упаковки.', res.draft)
        return
      }
      setBarcodeProduct({ ...product, grams: product.defaultGrams || 100 })
      if (res.catalogTotal !== undefined) {
        onCatalogUpdated?.(res.catalogTotal, res.communityCount)
      }
      if (product.savedToCatalog) {
        onNotify?.('Товар найден и сохранён в общую базу «Диетика»')
      }
    } catch (err) {
      if (request !== analysisEpoch.current) return
      const status = (err as { status?: number })?.status
      setBarcodeProduct(null)
      if (status === 404 || status === 502) {
        openBarcodeDraft(code, status === 404
          ? 'Товар с этим кодом не найден в пищевых каталогах.'
          : 'Внешний каталог сейчас недоступен. Повторите поиск или заполните карточку с упаковки.')
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Штрихкод не найден')
      }
    } finally {
      if (request === analysisEpoch.current) setLoading(false)
    }
  }

  const openBarcodeDraft = (code: string, reason: string, draft?: FoodLabelDraft) => {
    setBarcodeMissingCode(code)
    setBarcodeDraftReason(reason)
    setMissingForm({
      name: draft?.name || '', brand: draft?.brand || '', store: '', grams: '100',
      kcal: String(draft?.kcalPer100 ?? ''), prot: String(draft?.proteinPer100 ?? ''),
      fat: String(draft?.fatPer100 ?? ''), carbs: String(draft?.carbsPer100 ?? ''),
    })
  }

  const handleReadFoodLabel = async (file: File) => {
    const epoch = analysisEpoch.current
    setReadingLabel(true)
    setErrorMsg('')
    try {
      const { draft } = await api.readFoodLabel(await fileToCompressedDataUrl(file, 1600))
      if (epoch !== analysisEpoch.current) return
      setMissingForm((form) => ({
        ...form, name: draft.name || form.name, brand: draft.brand || form.brand,
        kcal: String(draft.kcalPer100 ?? form.kcal), prot: String(draft.proteinPer100 ?? form.prot),
        fat: String(draft.fatPer100 ?? form.fat), carbs: String(draft.carbsPer100 ?? form.carbs),
      }))
      setBarcodeDraftReason('Сверьте заполненные поля с этикеткой. Неразборчивые данные добавьте вручную.')
    } catch (error) {
      if (epoch === analysisEpoch.current) setErrorMsg(error instanceof Error ? error.message : 'Не удалось прочитать этикетку.')
    } finally {
      if (epoch === analysisEpoch.current) setReadingLabel(false)
    }
  }

  const handleSaveMissingBarcode = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!barcodeMissingCode || !missingForm.name.trim() || readingLabel) return
    const nutrition = [missingForm.kcal, missingForm.prot, missingForm.fat, missingForm.carbs]
    if (nutrition.some((value, i) => !value.trim() || !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > (i === 0 ? 950 : 100))
      || nutrition.slice(1).reduce((sum, value) => sum + Number(value), 0) > 100.5) {
      setErrorMsg('Проверьте значения КБЖУ на 100 г по этикетке. Для нулевого значения введите 0.')
      return
    }
    setSavingMissingBarcode(true)
    setErrorMsg('')
    try {
      const stores = missingForm.store
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const grams = Math.max(1, Math.round(Number(missingForm.grams || 100)))
      const contrib = await api.contributeFood({
        name: missingForm.name.trim(),
        brand: missingForm.brand.trim() || undefined,
        stores: stores.length ? stores : undefined,
        barcode: barcodeMissingCode,
        category: 'Готовые блюда',
        iconKey: 'dish',
        kcalPer100: Math.max(0, Math.round(Number(missingForm.kcal || 0))),
        proteinPer100: Math.max(0, Number(missingForm.prot || 0)),
        fatPer100: Math.max(0, Number(missingForm.fat || 0)),
        carbsPer100: Math.max(0, Number(missingForm.carbs || 0)),
        fiberPer100: 0,
        defaultGrams: grams,
        source: 'barcode',
      })
      onCatalogUpdated?.(contrib.catalogTotal, contrib.communityCount, contrib.customFoods)
      const item = contrib.item
      setBarcodeMissingCode('')
      setBarcodeProduct({
        code: barcodeMissingCode,
        foodId: item.id,
        name: item.name,
        brand: item.brand || '',
        stores: item.stores,
        category: item.category,
        iconKey: item.iconKey,
        imageUrl: item.imageUrl || null,
        kcalPer100: item.kcalPer100,
        proteinPer100: item.proteinPer100,
        fatPer100: item.fatPer100,
        carbsPer100: item.carbsPer100,
        fiberPer100: item.fiberPer100,
        grams,
      })
      onNotify?.('Товар сохранён у вас и отправлен на проверку')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Не удалось сохранить товар в базу')
    } finally {
      setSavingMissingBarcode(false)
    }
  }

  const readBarcode = async (image?: File) => {
    stopCamera()
    const scan = new AbortController()
    barcodeReadingRef.current = scan
    setReadingBarcode(true)
    setErrorMsg('')
    setCameraError('')
    try {
      const read = image
        ? await (await import('@/lib/productScanner')).scanProductCode(image)
        : await readMaxQrCode(scan.signal).then((value) => ({
          code: value ? getProductCode(value, 'QRCode') : null, unrecognized: Boolean(value),
        }))
      if (scan.signal.aborted) return
      if (read.code) await handleBarcodeLookup(read.code)
      else if (read.unrecognized) setErrorMsg('В этом коде нет номера товара. Попробуйте код с упаковки или введите его цифры.')
      else if (image) setErrorMsg('На снимке код не считался. Поднесите упаковку ближе или введите цифры.')
    } catch {
      if (!scan.signal.aborted) {
        setErrorMsg('Не удалось считать код. Попробуйте ещё раз или введите цифры с упаковки.')
      }
    } finally {
      if (barcodeReadingRef.current === scan) {
        barcodeReadingRef.current = null
        setReadingBarcode(false)
      }
    }
  }

  useEffect(() => {
    if (!open || mode !== 'barcode' || !cameraActive) return
    const video = videoRef.current
    if (!video) return

    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) return
    const request = cameraEpoch.current
    let timer: number | undefined
    let stopped = false
    let frameIndex = 0
    const active = () => !stopped && request === cameraEpoch.current

    const scan = async () => {
      try {
        if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
          const { scanProductCode, scanProductCodeFromVideo } = await import('@/lib/productScanner')
          if (!active()) return

          // 1. Сначала пробуем быстрый аппаратный сканер браузера (Android Chrome / WebView)
          const nativeRes = await scanProductCodeFromVideo(video)
          if (!active()) return
          if (nativeRes.code) {
            void handleBarcodeLookup(nativeRes.code)
            return
          }

          // 2. Затем ZXing в высоком разрешении (чередуем центральную область прицела и полный кадр)
          const vw = video.videoWidth
          const vh = video.videoHeight
          const scanCrop = frameIndex % 2 === 0
          frameIndex += 1
          if (scanCrop) {
            const cropW = Math.round(vw * 0.86)
            const cropH = Math.round(vh * 0.54)
            const sx = Math.round((vw - cropW) / 2)
            const sy = Math.round((vh - cropH) / 2)
            const scale = Math.min(1, 1440 / Math.max(cropW, cropH))
            const width = Math.max(1, Math.round(cropW * scale))
            const height = Math.max(1, Math.round(cropH * scale))
            if (canvas.width !== width) canvas.width = width
            if (canvas.height !== height) canvas.height = height
            context.drawImage(video, sx, sy, cropW, cropH, 0, 0, width, height)
          } else {
            const scale = Math.min(1, 1440 / Math.max(vw, vh))
            const width = Math.max(1, Math.round(vw * scale))
            const height = Math.max(1, Math.round(vh * scale))
            if (canvas.width !== width) canvas.width = width
            if (canvas.height !== height) canvas.height = height
            context.drawImage(video, 0, 0, width, height)
          }

          const { code, unrecognized } = await scanProductCode(context.getImageData(0, 0, canvas.width, canvas.height))
          if (!active()) return
          if (code) {
            void handleBarcodeLookup(code)
            return
          }
          if (unrecognized || nativeRes.unrecognized) {
            setCameraError('Наведите камеру на код товара с упаковки.')
          }
        }
        if (active()) timer = window.setTimeout(scan, 220)
      } catch {
        if (!active()) return
        stopCamera()
        setCameraError('Не удалось запустить сканер. Попробуйте выбрать снимок или введите цифры.')
      }
    }

    void scan()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [open, mode, cameraActive])

  const updateDraftGrams = (idx: number, newGrams: number) => {
    setDraftItems((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item
        const grams = Math.max(1, Math.round(newGrams))
        const f = grams / 100
        return {
          ...item,
          grams,
          portionNeedsReview: false,
          portionNote: `${grams} г указано вручную`,
          kcal: Math.round(item.kcalPer100 * f),
          protein: Math.round(item.proteinPer100 * f * 10) / 10,
          fat: Math.round(item.fatPer100 * f * 10) / 10,
          carbs: Math.round(item.carbsPer100 * f * 10) / 10,
          fiber: Math.round(item.fiberPer100 * f * 10) / 10,
        }
      }),
    )
    setManualSaved(false)
  }

  const handleSelectAlternative = async (idx: number, alt: FoodAlternativeOption) => {
    const current = draftItems[idx]
    if (!current) return
    if (current.foodId === alt.foodId && current.name === alt.name) return

    const nextDrafts = draftItems.map((item, i) => {
      if (i !== idx) return item
      const grams = item.grams || 100
      const f = grams / 100
      return {
        ...item,
        foodId: alt.foodId,
        name: alt.name,
        category: alt.category,
        iconKey: alt.iconKey,
        imageUrl: alt.imageUrl ?? null,
        brand: alt.brand,
        stores: alt.stores,
        estimateSource: undefined,
        nutritionReference: alt.nutritionReference,
        isNewReference: Boolean(alt.nutritionReference && !allFoods.some((food) => food.id === alt.foodId)),
        kcalPer100: alt.kcalPer100,
        proteinPer100: alt.proteinPer100,
        fatPer100: alt.fatPer100,
        carbsPer100: alt.carbsPer100,
        fiberPer100: alt.fiberPer100,
        kcal: Math.round(alt.kcalPer100 * f),
        protein: Math.round(alt.proteinPer100 * f * 10) / 10,
        fat: Math.round(alt.fatPer100 * f * 10) / 10,
        carbs: Math.round(alt.carbsPer100 * f * 10) / 10,
        fiber: Math.round(alt.fiberPer100 * f * 10) / 10,
      }
    })

    setDraftItems(nextDrafts)

    if (autoSavedIds.length > 0 && manualSaved) {
      await handleSaveManualOrUpdated(nextDrafts)
    } else {
      setManualSaved(false)
    }
  }

  const handleSaveManualOrUpdated = async (items = draftItems) => {
    if (items.length === 0 || saving) return
    setSavingDraft(true)
    setSaveError('')
    try {
      const created = await onSaveItems(
        items.map((item) => ({
          date: selectedDate,
          mealType: chosenMeal,
          foodId: item.foodId || null,
          name: item.name,
          category: item.category,
          iconKey: item.iconKey,
          imageDataUrl: item.imageUrl || (mode === 'camera' ? capturedImage : null),
          grams: item.grams,
          kcalPer100: item.kcalPer100,
          proteinPer100: item.proteinPer100,
          fatPer100: item.fatPer100,
          carbsPer100: item.carbsPer100,
          fiberPer100: item.fiberPer100,
          source: mode === 'camera' && capturedImage ? 'camera' : mode === 'voice' ? 'voice' : 'text',
          confidence: item.confidence,
          note: item.estimateSource
            ? [ESTIMATE_LABEL[item.estimateSource], item.portionNote].filter(Boolean).join('. ')
            : item.portionNote || '',
        })),
        autoSavedIds,
      )
      setAutoSavedIds(created.map((c) => c.id))
      setManualSaved(true)
      if (activeJob && (activeJob.status === 'completed' || activeJob.status === 'failed')) {
        void onDismissJob?.(activeJob.id)
      }
    } catch (error) {
      setManualSaved(false)
      setSaveError(error instanceof Error ? error.message : 'Не удалось записать в дневник')
    } finally {
      setSavingDraft(false)
    }
  }

  const saveBarcodeToDiary = async () => {
    if (!barcodeProduct || saving) return
    setSavingBarcode(true)
    setSaveError('')
    const { brand, name } = barcodeProduct
    const title = brand && !name.toLowerCase().includes(brand.toLowerCase()) ? `${name} (${brand})` : name
    try {
      await onSaveItems([{
        date: selectedDate,
        mealType: chosenMeal,
        foodId: barcodeProduct.foodId || null,
        name: title,
        category: barcodeProduct.category || 'Магазинные товары',
        iconKey: barcodeProduct.iconKey || 'dish',
        imageDataUrl: barcodeProduct.imageUrl,
        grams: barcodeProduct.grams,
        kcalPer100: barcodeProduct.kcalPer100,
        proteinPer100: barcodeProduct.proteinPer100,
        fatPer100: barcodeProduct.fatPer100,
        carbsPer100: barcodeProduct.carbsPer100,
        fiberPer100: barcodeProduct.fiberPer100,
        source: 'barcode',
        confidence: 1,
      }])
      setBarcodeSaved(true)
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Не удалось записать в дневник')
    } finally {
      setSavingBarcode(false)
    }
  }

  const undoDraftRecord = async () => {
    setSavingDraft(true)
    setSaveError('')
    try {
      await onDeleteItems(autoSavedIds)
      setAutoSavedIds([])
      setManualSaved(false)
      onNotify?.('Запись отменена')
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Не удалось отменить запись')
    } finally {
      setSavingDraft(false)
    }
  }

  const resetPhoto = () => {
    analysisEpoch.current++
    if (activeJob && (activeJob.status === 'completed' || activeJob.status === 'failed')) {
      void onDismissJob?.(activeJob.id)
    }
    setLoading(false)
    setTranscribingVoice(false)
    setClarifying(false)
    setCapturedImage(null)
    setPhotoCaption('')
    setLastQueryText('')
    setClarifyInput('')
    setResult(null)
    setDraftItems([])
    setHistory([])
    setAutoSavedIds([])
    setManualSaved(false)
    setErrorMsg('')
    setSaveError('')
    setBarcodeProduct(null)
  }

  const handleModalClose = () => {
    if (saving) return
    if (activeJob && (activeJob.status === 'completed' || activeJob.status === 'failed')) {
      void onDismissJob?.(activeJob.id)
    }
    onClose()
  }

  const switchMode = (nextMode: FoodAnalysisMode | 'barcode') => {
    if (nextMode === mode) return
    analysisEpoch.current++
    if (activeJob && (activeJob.status === 'completed' || activeJob.status === 'failed')) {
      void onDismissJob?.(activeJob.id)
    }
    setLoading(false)
    setTranscribingVoice(false)
    setClarifying(false)
    stopListening(true)
    if (mode !== 'barcode') {
      draftsByMode.current[mode] = {
        result, items: draftItems, meal: chosenMeal, mealChoice, history, savedIds: autoSavedIds,
        recorded: manualSaved, lastQuery: lastQueryText, clarification: clarifyInput,
      }
    }
    const draft = nextMode === 'barcode' ? undefined : draftsByMode.current[nextMode]
    setMode(nextMode)
    setErrorMsg('')
    setSaveError('')
    setBarcodeProduct(null)
    setBarcodeMissingCode('')
    setBarcodeNonFood(null)
    setReadingLabel(false)
    setBarcodeSaved(false)
    setResult(draft?.result ?? null)
    setDraftItems(draft?.items ?? [])
    setHistory(draft?.history ?? [])
    setAutoSavedIds(draft?.savedIds ?? [])
    setManualSaved(draft?.recorded ?? false)
    if (draft) setMealChoice(draft.mealChoice)
    setChosenMeal(draft?.meal ?? (mealChoice === 'auto' ? guessMealBySchedule(schedule) : mealChoice))
    setLastQueryText(draft?.lastQuery ?? '')
    setClarifyInput(draft?.clarification ?? '')
    bodyRef.current?.scrollTo(0, 0)
  }

  const autoNowMeal = guessMealBySchedule(schedule)
  const isBarcode = mode === 'barcode'
  const textOnly = initialMode === 'text'
  const isPhoto = mode === 'camera' && Boolean(capturedImage)
  const otherDraftMode = (['voice', 'camera'] as const).find((key) => {
    const draft = draftsByMode.current[key]
    return key !== mode && Boolean(draft && draft.items.length > 0 && !draft.recorded)
  })
  const isRefiningLoading = loading && clarifying && Boolean(result)
  const showRefiningResult = Boolean(result && (!loading || clarifying))
  const hasDraftResult = !isBarcode && showRefiningResult && draftItems.length > 0
  const showInput = !hasDraftResult || editingAfterResult
  useEffect(() => {
    setEditingAfterResult(false)
    if (hasDraftResult && !clarifying) bodyRef.current?.scrollTo(0, 0)
  }, [hasDraftResult, mode, clarifying])
  const needsPortionReview = draftItems.some(
    (it) =>
      it.portionNeedsReview ||
      Boolean(it.estimateSource) ||
      Boolean(it.portionNote && /≈|проверьте|предварительн|способ не указан|уточните|ориентир|стандартная порция|оценка порции/i.test(it.portionNote)),
  )
  const showUnresolved = Boolean(result?.needsClarification && (!draftItems.length || result.unresolvedItems?.length))
  const canRetryAnalysis = Boolean(lastQueryText || isPhoto)
  const retryAnalysis = () => void runAnalysis({
    text: isPhoto ? photoCaption : lastQueryText,
    image: isPhoto ? capturedImage ?? undefined : undefined,
    forceAi: aiStatus.configured && !isPhoto,
  })
  const showDiaryAction = isBarcode
    ? !loading && !readingBarcode && Boolean(barcodeProduct)
    : (!loading || clarifying) && draftItems.length > 0
  const recorded = isBarcode ? barcodeSaved : manualSaved
  const recordVerb = !isBarcode && autoSavedIds.length ? 'Обновить' : 'Записать'
  const diaryAction = saving
    ? 'Записываем…'
    : isRefiningLoading
      ? 'Обновляем расчёт…'
      : recorded
        ? otherDraftMode ? 'К черновику' : 'Готово'
        : `${recordVerb} в «${MEAL_LABELS[chosenMeal]}»`
  const changeChosenMeal = (meal: MealType) => {
    if (meal !== chosenMeal) setManualSaved(false)
    setChosenMeal(meal)
  }
  const barcodeAdvice = barcodeProduct ? evaluateFoodAgainstHealth(barcodeProduct, profile) : null
  const describedFoodAdvice = result?.needsClarification && draftItems.length === 0 && lastQueryText
    ? evaluateFoodAgainstHealth({ name: lastQueryText }, profile)
    : null

  if (!open) return null

  return (
      <dialog ref={dialogRef} className={`modal-sheet assistant-sheet no-print ${textOnly ? 'assistant-text-only' : ''}`} aria-labelledby="assistant-title"
        onCancel={(event) => event.preventDefault()}>
        {/* Шапка */}
        <div
          className="assistant-header"
        >
          <div className="section-leading gap-3">
            <div className="w-9 h-9 rounded-xl bg-[var(--input-bg)] border border-[var(--glass-border)] grid place-items-center shrink-0">
              <KaloriumIcon name="kalorium" className="w-6 h-6" />
            </div>
            <div>
              <h3 id="assistant-title" className="text-[15px] font-bold text-[var(--text-primary)] leading-tight">{textOnly ? 'Добавить еду текстом' : 'Умное добавление еды'}</h3>
              {!textOnly && <p className="assistant-subtitle text-[11px] text-[var(--text-muted)]">
                {aiStatus.configured
                  ? 'Ассистент «Диетика» · фото, живой голос и автоподбор КБЖУ'
                  : 'Поиск по локальной базе · голос и текст'}
              </p>}
            </div>
          </div>

          <button type="button" onClick={handleModalClose} disabled={saving} className="icon-btn assistant-close" aria-label="Закрыть" autoFocus={!textOnly}>
            <KaloriumIcon name="zakryt" className="w-4 h-4" />
          </button>
        </div>

        {/* Тело модалки */}
        <div ref={bodyRef} className="assistant-body" inert={saving}>
          {!textOnly && showInput && <div className={`assistant-controls ${loading ? 'assistant-locked' : ''}`} role="group" aria-label="Настройки записи" inert={loading}>
            <div className="assistant-modes" role="group" aria-label="Способ добавления">
              <button
                type="button"
                onClick={() => switchMode('voice')}
                aria-pressed={mode === 'voice'}
                className={`chip assistant-mode-btn ${mode === 'voice' ? 'active' : ''}`}
              >
                <KaloriumIcon name="golos" className="w-7 h-7" variant={mode === 'voice' ? 'on-accent' : 'default'} />
                <span>Голос</span>
              </button>
              <button
                type="button"
                onClick={() => switchMode('camera')}
                aria-pressed={mode === 'camera'}
                className={`chip assistant-mode-btn ${mode === 'camera' ? 'active' : ''}`}
              >
                <KaloriumIcon name="foto-edy" className="w-7 h-7" variant={mode === 'camera' ? 'on-accent' : 'default'} />
                <span>Фото</span>
              </button>
              <button
                type="button"
                onClick={() => switchMode('barcode')}
                aria-pressed={mode === 'barcode'}
                className={`chip assistant-mode-btn ${mode === 'barcode' ? 'active' : ''}`}
              >
                <KaloriumIcon name="shtrihkod" className="w-7 h-7" variant={mode === 'barcode' ? 'on-accent' : 'default'} />
                <span>Штрихкод / QR</span>
              </button>
            </div>

            {mode === 'voice' && <label className="assistant-autolog">
              <span className="switch">
                <input type="checkbox" checked={autoLog} onChange={(e) => setAutoLog(e.target.checked)} />
                <span className="switch-track">
                  <span className="switch-thumb" />
                </span>
              </span>
              <span>Автозапись одной точной позиции</span>
            </label>}
          </div>}

          {hasDraftResult && !loading && <button type="button" className="assistant-clarify-trigger justify-self-start"
            aria-expanded={editingAfterResult} onClick={() => setEditingAfterResult((value) => !value)}>
            {editingAfterResult ? 'Свернуть ввод' : isPhoto ? 'Изменить фото или подпись' : 'Изменить запрос'}
          </button>}

          {otherDraftMode && (
            <button
              type="button"
              className="assistant-clarify-trigger justify-self-start"
              disabled={loading}
              onClick={() => switchMode(otherDraftMode)}
            >
              {otherDraftMode === 'voice' ? 'К текстовому черновику' : 'К черновику с фото'}
            </button>
          )}

          {/* РЕЖИМ КАМЕРА / ФОТО */}
          {mode === 'camera' && showInput && (
            <div className={`space-y-3 ${loading ? 'assistant-locked' : ''}`} inert={loading}>
              {!photoAvailable ? (
                <>
                  <div className="scan-stage p-6 text-center space-y-3">
                    <div className="w-12 h-12 mx-auto rounded-2xl bg-[var(--input-bg)] border border-[var(--glass-border)] grid place-items-center">
                      <KaloriumIcon name="foto-edy" className="w-7 h-7" />
                    </div>
                    <div className="space-y-1 max-w-md mx-auto">
                      <div className="text-sm font-bold text-[var(--text-primary)]">
                        Определение блюд по фото сейчас ограничено
                      </div>
                      <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                        Ассистент «Диетика» на данный момент ограничен в работе. Попробуйте позже либо просто введите
                        название вручную или продиктуйте голосом — расчёт подберётся из встроенной базы продуктов.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => switchMode('voice')}
                        className="pill-btn accent flex-none px-4"
                      >
                        Ввести голосом или текстом
                      </button>
                    </div>
                  </div>

                </>
              ) : (
                <>
                  {!capturedImage ? (
                    <div className="scan-stage food-photo-stage">
                      <video ref={videoRef} autoPlay playsInline muted className={cameraActive ? '' : 'invisible'} />
                      {!cameraActive && (
                        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-black/45">
                          <p className="text-sm font-semibold text-white/90 max-w-xs">
                            {cameraError || (cameraOpening ? 'Включаем камеру…' : 'Откройте камеру или выберите снимок.')}
                          </p>
                          <button
                            type="button"
                            onClick={() => fileInputRef.current?.click()}
                            className="mt-4 pill-btn accent flex-none px-5 py-2.5"
                          >
                            <KaloriumIcon name="zagruzit-foto" className="w-4 h-4" />
                            Выбрать фото
                          </button>
                          {!cameraOpening && (
                            <button type="button" onClick={() => void startCamera()} className="mt-2 pill-btn">
                              Включить камеру
                            </button>
                          )}
                        </div>
                      )}
                      {cameraActive && (
                        <div className="absolute bottom-3 inset-x-3 flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => setFacingMode((m) => (m === 'environment' ? 'user' : 'environment'))}
                            className="icon-btn bg-black/60 text-white border-white/20"
                            title="Переключить камеру"
                          >
                            <KaloriumIcon name="pereklyuchit-kameru" className="w-5 h-5" />
                          </button>
                          <button
                            type="button"
                            onClick={handleTakeShot}
                            className="pill-btn accent flex-none px-6 py-2.5"
                          >
                            Снять и посчитать
                          </button>
                          <button
                            type="button"
                            onClick={() => fileInputRef.current?.click()}
                            className="icon-btn bg-black/60 text-white border-white/20"
                            title="Загрузить фото"
                          >
                            <KaloriumIcon name="zagruzit-foto" className="w-5 h-5" />
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="scan-stage food-photo-stage">
                      {loading && <div className="laser-line scanning" />}
                      <img
                        src={capturedImage}
                        alt="Снимок блюда"
                      />
                      <button
                        type="button"
                        onClick={resetPhoto}
                        className="absolute top-3 right-3 px-3 py-1.5 rounded-xl bg-black/70 border border-white/15 text-white text-xs font-semibold flex items-center gap-1.5 hover:bg-black/85 transition z-20"
                      >
                        <KaloriumIcon name="obnovit" className="w-3.5 h-3.5" />
                        Переснять
                      </button>
                    </div>
                  )}

                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handleFilePicked}
                    className="hidden"
                  />

                  <div className="flex gap-2">
                    <input
                      type="text"
                      name="kalorium-photo-caption"
                      aria-label="Подпись к фото"
                      autoComplete="off"
                      value={photoCaption}
                      onChange={(e) => setPhotoCaption(e.target.value)}
                      placeholder="Подпись к фото"
                      className="bio-input min-w-0 flex-1 text-sm"
                    />
                    {capturedImage && (
                      <button
                        type="button"
                        disabled={loading}
                        onClick={() => void runAnalysis({ image: capturedImage, text: photoCaption })}
                        className="pill-btn accent flex-none px-5"
                      >
                    Разобрать
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* РЕЖИМ ГОЛОС И ТЕКСТ С ЖИВОЙ ЗВУКОВОЙ ВОЛНОЙ */}
          {(mode === 'voice' || mode === 'text') && showInput && (
            <div className={`space-y-3 ${loading ? 'assistant-locked' : ''}`} inert={loading}>
              {!textOnly && <div
                className={`assistant-voice-stage text-center rounded-2xl border transition-colors ${
                  mainListening ? 'is-listening' : transcribingVoice || loading ? 'is-processing' : ''
                }`}
                style={{
                  background: mainListening || transcribingVoice ? 'var(--accent-soft)' : 'var(--input-bg)',
                  borderColor: mainListening || transcribingVoice ? 'var(--accent-1)' : 'var(--glass-border)',
                }}
              >
                <button
                  type="button"
                  disabled={!speechSupported || !secureContextOk}
                  onClick={() => startVoiceDictation('main')}
                  className={`assistant-mic mx-auto flex items-center justify-center text-white transition ${
                    mainListening
                      ? 'bg-[var(--c-danger)] mic-pulse'
                      : transcribingVoice || loading
                        ? 'icon-btn primary is-processing'
                        : !speechSupported || !secureContextOk
                          ? 'icon-btn opacity-45 cursor-not-allowed'
                          : 'icon-btn primary mic-ready'
                  }`}
                  title={
                    !secureContextOk
                      ? 'Микрофон требует HTTPS'
                      : !speechSupported
                        ? 'Голосовой ввод не поддерживается этим браузером'
                        : mainListening
                          ? 'Остановить запись'
                          : 'Включить микрофон'
                  }
                >
                  {mainListening ? (
                    <KaloriumIcon name="ostanovit-mikrofon" className="w-6 h-6" />
                  ) : (
                    <KaloriumIcon name="golos" className="w-7 h-7" variant="on-accent" />
                  )}
                </button>

                {/* Живая звуковая волна */}
                <div className={`waveform ${mainListening || transcribingVoice || loading ? 'listening' : ''} ${((mainListening && !hasLiveMeter) || transcribingVoice || loading) ? 'idle-pulse' : ''}`}>
                  {barLevels.map((h, i) => (
                    <span
                      key={i}
                      className="wave-bar"
                      style={{
                        height: mainListening ? (hasLiveMeter ? `${h}px` : undefined) : (transcribingVoice || loading ? undefined : '10px'),
                        opacity: mainListening ? (soundActive ? 1 : 0.65) : transcribingVoice || loading ? 0.85 : 0.35,
                      }}
                    />
                  ))}
                </div>

                {loading ? (
                  <div className="space-y-1">
                    <p className="text-sm font-bold text-[var(--accent-ink)]" role="status">
                      Разбираем блюда и считаем КБЖУ…
                    </p>
                  </div>
                ) : transcribingVoice ? (
                  <div className="space-y-2.5">
                    <p className="text-sm font-bold text-[var(--accent-ink)]" role="status">Расшифровываем вашу речь…</p>
                    <button type="button" className="pill-btn assistant-voice-cancel mx-auto" onClick={() => stopListening(true)}>
                      Отменить
                    </button>
                  </div>
                ) : mainListening ? (
                  <div className="space-y-2.5">
                    <div className="text-sm font-bold text-[var(--accent-ink)]" role="status">
                      {mediaRecorderRef.current
                        ? 'Слушаю… Нажмите микрофон или кнопку ниже, когда закончите'
                        : 'Слушаю… Остановлюсь после паузы'}
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button type="button" className="pill-btn accent assistant-voice-done" onClick={() => stopListening(false)}>
                        Готово, разобрать
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="text-sm font-bold text-[var(--text-primary)]">
                    {!secureContextOk
                      ? 'Для микрофона нужен HTTPS — введите блюдо текстом ниже'
                      : speechSupported
                        ? 'Нажмите микрофон и продиктуйте блюдо'
                        : 'Голос не поддерживается в этом браузере — введите текстом ниже'}
                  </div>
                )}

                {!mainListening && !transcribingVoice && !loading && !textInput.trim() && (
                  <p className="text-xs text-[var(--text-muted)] max-w-md mx-auto mt-1.5">
                    Например: «На обед тарелка борща 350 г со сметаной, два куска хлеба и яблоко»
                  </p>
                )}

                {(!transcribingVoice || Boolean(textInput.trim())) && (() => {
                  const showManualSubmit = voiceEditedManually && Boolean(textInput.trim()) && !loading && !mainListening && !transcribingVoice
                  return (
                    <div className={`assistant-voice-entry mt-3 text-left ${showManualSubmit ? '' : 'no-submit'}`}>
                      <textarea
                        ref={voiceInputRef}
                        rows={2}
                        name="kalorium-voice-text-input"
                        aria-label="Текст или диктовка"
                        autoComplete="off"
                        readOnly={loading || mainListening || transcribingVoice}
                        value={textInput}
                        onChange={(e) => {
                          setTextInput(e.target.value)
                          setVoiceEditedManually(Boolean(e.target.value.trim()))
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault()
                            submitVoiceText()
                          }
                        }}
                        placeholder="Блюдо и примерный вес…"
                        className="bio-input min-w-0"
                      />
                      {showManualSubmit && (
                        <button
                          type="button"
                          onClick={submitVoiceText}
                          className="pill-btn accent assistant-voice-submit"
                        >
                          Разобрать
                        </button>
                      )}
                    </div>
                  )
                })()}
              </div>}

              {textOnly && <div className="assistant-voice-entry">
                <textarea
                  ref={voiceInputRef}
                  rows={2}
                  name="kalorium-voice-text-input"
                  aria-label="Название блюда и вес"
                  autoFocus={!initialQuery}
                  autoComplete="off"
                  readOnly={loading || mainListening || transcribingVoice}
                  value={textInput}
                  onChange={(e) => setTextInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      submitVoiceText()
                    }
                  }}
                  placeholder="Например, омлет 150 г"
                  className="bio-input min-w-0"
                />
                <button
                  type="button"
                  disabled={loading || mainListening || transcribingVoice || !textInput.trim()}
                  onClick={submitVoiceText}
                  className="pill-btn accent assistant-voice-submit"
                >
                  Найти
                </button>
              </div>}

              {!loading && errorMsg && (
                <div className="rounded-2xl p-3 text-xs border border-[var(--c-danger)]/40 bg-[var(--c-danger)]/10 text-[var(--c-danger)] font-medium">
                  <p>{errorMsg}</p>
                  {canRetryAnalysis && (
                    <button type="button" className="assistant-clarify-trigger mt-2" onClick={retryAnalysis}>
                      Проверить ещё раз
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* РЕЖИМ ШТРИХКОД */}
          {mode === 'barcode' && (
            <div className="space-y-3">
              {(!barcodeProduct && !barcodeMissingCode && !barcodeNonFood || cameraActive || cameraOpening) && (
              <div
                className={`scan-stage barcode-stage ${cameraActive ? 'is-live' : ''}`}
                onClick={cameraActive ? refocusCamera : undefined}
              >
                <video ref={videoRef} autoPlay playsInline muted className={cameraActive ? '' : 'invisible'} />
                {cameraActive ? (
                  <>
                    <div className="barcode-target" aria-hidden="true"><div className="laser-line scanning" /></div>
                    <span className="barcode-camera-caption" role="status">
                      {cameraError || 'Наведите на код · коснитесь для фокуса'}
                    </span>
                  </>
                ) : (
                  <div className="barcode-camera-message" role="status">
                    <KaloriumIcon name="shtrihkod" className="w-7 h-7" />
                    <p>{loading ? 'Ищем товар по коду…' : readingBarcode ? 'Считываем код…' : cameraOpening ? 'Включаем камеру…'
                      : cameraError || 'Отсканируйте код с упаковки'}</p>
                  </div>
                )}
              </div>
              )}
              <div className="barcode-actions-row">
                {!cameraActive && !cameraOpening && (
                  <button
                    type="button"
                    className="pill-btn barcode-action-btn"
                    disabled={loading || readingBarcode}
                    onClick={() => {
                      setBarcodeProduct(null)
                      setBarcodeMissingCode('')
                      setBarcodeNonFood(null)
                      setBarcodeSaved(false)
                      setErrorMsg('')
                      void startCamera()
                    }}
                  >
                    <KaloriumIcon name="obnovit" className="w-4 h-4" />
                    <span>
                      {barcodeProduct || barcodeMissingCode || barcodeNonFood
                        ? 'Сканировать другой код'
                        : cameraError
                          ? 'Повторить камеру'
                          : 'Включить камеру'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className={`pill-btn ${cameraActive ? '' : 'accent'} barcode-action-btn`}
                  disabled={loading || readingBarcode}
                  onClick={() => barcodeFileRef.current?.click()}
                >
                  <KaloriumIcon name="foto-edy" className="w-4 h-4" variant={cameraActive ? 'default' : 'on-accent'} />
                  <span>{cameraActive ? 'Считать по фото' : 'Сфотографировать код'}</span>
                </button>
                {Boolean(getMaxLaunchData()) && !cameraActive && !cameraOpening && (
                  <button
                    type="button"
                    className="pill-btn barcode-action-btn"
                    disabled={loading || readingBarcode}
                    onClick={() => void readBarcode()}
                  >
                    <KaloriumIcon name="shtrihkod" className="w-4 h-4" />
                    <span>Сканер QR в MAX</span>
                  </button>
                )}
              </div>
              <input ref={barcodeFileRef} type="file" accept="image/*" className="hidden"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0]
                  event.currentTarget.value = ''
                  if (file) void readBarcode(file)
                }} />
              <div className="flex gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="Цифры штрихкода"
                  value={barcodeInput}
                  onChange={(e) => setBarcodeInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !loading && !readingBarcode) void handleBarcodeLookup()
                  }}
                  placeholder="Цифры штрихкода"
                  className="bio-input mono min-w-0 flex-1 text-sm"
                />
                <button
                  type="button"
                  disabled={loading || readingBarcode}
                  onClick={() => void handleBarcodeLookup()}
                  className="pill-btn accent flex-none px-5"
                >
                  Найти
                </button>
              </div>

              {barcodeNonFood && !readingBarcode && (
                <div role="status" className="barcode-match rounded-2xl p-4 border border-[var(--glass-border-hover)] bg-[var(--input-bg)] space-y-1">
                  <p className="text-xs text-[var(--text-secondary)]">Непищевой товар · <span className="mono">{barcodeNonFood.code}</span></p>
                  <p className="font-bold text-[var(--text-primary)]">{barcodeNonFood.name}{barcodeNonFood.brand ? ` · ${barcodeNonFood.brand}` : ''}</p>
                  <p className="text-xs text-[var(--text-muted)]">{barcodeNonFood.source}</p>
                </div>
              )}
              {barcodeMissingCode && !barcodeProduct && !readingBarcode && (
                <form
                  onSubmit={handleSaveMissingBarcode}
                  className="barcode-draft rounded-2xl p-4 border border-[var(--glass-border-hover)] bg-[var(--input-bg)] space-y-3"
                >
                  <div className="text-xs font-bold text-[var(--text-primary)]">
                    <span className="mono block mb-1">{barcodeMissingCode}</span>
                    {barcodeDraftReason}
                  </div>
                  {photoAvailable && (
                    <div className="flex flex-wrap gap-2">
                      <input ref={labelFileRef} type="file" accept="image/*" capture="environment" className="hidden"
                        onChange={(event) => {
                          const file = event.currentTarget.files?.[0]
                          event.currentTarget.value = ''
                          if (file) void handleReadFoodLabel(file)
                        }}
                      />
                      <button type="button" className="pill-btn barcode-action-btn" disabled={readingLabel || savingMissingBarcode} onClick={() => labelFileRef.current?.click()}>
                        <KaloriumIcon name="foto-edy" className="w-4 h-4" />
                        <span>{readingLabel ? 'Читаем этикетку…' : 'Заполнить по фото этикетки'}</span>
                      </button>
                    </div>
                  )}
                  <fieldset disabled={readingLabel} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      type="text"
                      required
                      value={missingForm.name}
                      onChange={(e) => setMissingForm((f) => ({ ...f, name: e.target.value }))}
                      placeholder="Название с упаковки"
                      className="bio-input text-xs sm:col-span-3"
                    />
                    <input
                      type="text"
                      value={missingForm.brand}
                      onChange={(e) => setMissingForm((f) => ({ ...f, brand: e.target.value }))}
                      placeholder="Бренд (напр. ВкусВилл)"
                      className="bio-input text-xs"
                    />
                    <input
                      type="text"
                      list="kalorium-popular-stores"
                      value={missingForm.store}
                      onChange={(e) => setMissingForm((f) => ({ ...f, store: e.target.value }))}
                      placeholder="Магазин (напр. Пятёрочка)"
                      className="bio-input text-xs sm:col-span-2"
                    />
                    <datalist id="kalorium-popular-stores">
                      <option value="Пятёрочка" />
                      <option value="Магнит" />
                      <option value="ВкусВилл" />
                      <option value="Перекрёсток" />
                      <option value="Лента" />
                      <option value="Ашан" />
                      <option value="Дикси" />
                      <option value="Самокат" />
                    </datalist>
                  </div>
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                    <input
                      type="number"
                      required
                      min={0}
                      max={950}
                      value={missingForm.kcal}
                      onChange={(e) => setMissingForm((f) => ({ ...f, kcal: e.target.value }))}
                      placeholder="Ккал/100г"
                      className="bio-input mono text-xs"
                    />
                    <input
                      type="number"
                      required
                      step="0.1"
                      min={0}
                      max={100}
                      value={missingForm.prot}
                      onChange={(e) => setMissingForm((f) => ({ ...f, prot: e.target.value }))}
                      placeholder="Белки"
                      className="bio-input mono text-xs"
                    />
                    <input
                      type="number"
                      required
                      step="0.1"
                      min={0}
                      max={100}
                      value={missingForm.fat}
                      onChange={(e) => setMissingForm((f) => ({ ...f, fat: e.target.value }))}
                      placeholder="Жиры"
                      className="bio-input mono text-xs"
                    />
                    <input
                      type="number"
                      required
                      step="0.1"
                      min={0}
                      max={100}
                      value={missingForm.carbs}
                      onChange={(e) => setMissingForm((f) => ({ ...f, carbs: e.target.value }))}
                      placeholder="Углев."
                      className="bio-input mono text-xs"
                    />
                    <input
                      type="number"
                      min={1}
                      value={missingForm.grams}
                      onChange={(e) => setMissingForm((f) => ({ ...f, grams: e.target.value }))}
                      placeholder="Порция г"
                      className="bio-input mono text-xs"
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setBarcodeMissingCode('')}
                      className="pill-btn flex-none px-4 text-xs"
                    >
                      Отмена
                    </button>
                    <button
                      type="submit"
                      disabled={savingMissingBarcode}
                      className="pill-btn accent flex-none px-4 text-xs"
                    >
                      {savingMissingBarcode ? 'Сохраняем…' : 'Сохранить и отправить на проверку'}
                    </button>
                  </div>
                  </fieldset>
                </form>
              )}

              {barcodeProduct && !readingBarcode && (
                <div className="rounded-2xl p-4 border border-[var(--glass-border-hover)] bg-[var(--accent-soft)] space-y-3">
                  <div className="flex items-center gap-3">
                    <FoodArt iconKey={barcodeProduct.iconKey || 'dish'} imageUrl={barcodeProduct.imageUrl} size="md" alt={barcodeProduct.name} />
                    <div className="flex-1 min-w-0">
                      <div className="font-bold text-sm text-[var(--text-primary)] truncate">{barcodeProduct.name}</div>
                      {(barcodeProduct.brand || (barcodeProduct.stores && barcodeProduct.stores.length > 0)) && (
                        <div className="flex flex-wrap items-center gap-1.5 mt-1">
                          {barcodeProduct.brand && (
                            <span className="text-[11px] text-[var(--text-muted)]">{barcodeProduct.brand}</span>
                          )}
                          {barcodeProduct.stores?.map((st) => (
                            <span key={st} className="source-tag" style={{ marginLeft: 0 }}>
                              {st}
                            </span>
                          ))}
                          {barcodeProduct.savedToCatalog && (
                            <span className="text-[10px] font-semibold text-[var(--accent-ink)]">
                              · В общей базе
                            </span>
                          )}
                        </div>
                      )}
                      <div className="text-xs text-[var(--accent-ink)] font-semibold mt-1 mono">
                        На 100 г: {barcodeProduct.kcalPer100} ккал · Б {barcodeProduct.proteinPer100} · Ж{' '}
                        {barcodeProduct.fatPer100} · У {barcodeProduct.carbsPer100}
                      </div>
                    </div>
                  </div>
                  <LabAdvice advice={barcodeAdvice} />
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="number"
                      min={1}
                      disabled={savingBarcode || barcodeSaved}
                      aria-label="Вес порции по штрихкоду, г"
                      value={barcodeProduct.grams}
                      onChange={(e) =>
                        setBarcodeProduct((p) => (p ? { ...p, grams: Math.max(1, Number(e.target.value)) } : p))
                      }
                      className="bio-input mono assistant-grams"
                    />
                    <span className="text-xs text-[var(--text-secondary)]">г</span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Загрузка при первичном анализе */}
          {loading && !isRefiningLoading && (
            <AnalyzingBanner
              title="Идёт анализ блюда…"
              subtitle={
                mode === 'camera'
                  ? 'Изучаем блюдо на фото, оцениваем порцию и считаем КБЖУ'
                  : mode === 'barcode'
                    ? 'Ищем товар по штрихкоду и проверяем состав'
                    : 'Подбираем точный состав, вес порции и расчёт КБЖУ'
              }
              queuePosition={mode !== 'barcode' && activeJob?.status === 'queued' ? activeJob.queuePosition : undefined}
              onRunInBackground={mode !== 'barcode' ? handleModalClose : undefined}
            />
          )}

          {!loading && errorMsg && mode !== 'voice' && mode !== 'text' && (
            <div className="rounded-2xl p-3 text-xs border border-[var(--c-danger)]/40 bg-[var(--c-danger)]/10 text-[var(--c-danger)] font-medium">
              <p>{errorMsg}</p>
              {canRetryAnalysis && mode !== 'barcode' && (
                <button type="button" className="assistant-clarify-trigger mt-2" onClick={retryAnalysis}>
                  Проверить ещё раз
                </button>
              )}
              {isPhoto && photoCaption.trim() && (
                <button type="button" className="assistant-clarify-trigger mt-2" onClick={() => void runAnalysis({
                  text: photoCaption, image: capturedImage || undefined, catalogOnly: true,
                })}>
                  Найти продукты по подписи
                </button>
              )}
            </div>
          )}

          {/* Результат распознавания */}
          {showRefiningResult && result && (
            <section
              className={`assistant-result ${isRefiningLoading ? 'is-updating' : ''}`}
              aria-label="Результат распознавания"
            >
              <div className="assistant-result-locked" inert={isRefiningLoading} aria-busy={isRefiningLoading}>
              {manualSaved && autoSavedIds.length > 0 && (
                <button type="button" className="assistant-undo-record" onClick={() => void undoDraftRecord()}>
                  Отменить запись
                </button>
              )}
              {showUnresolved && (
                <div className="rounded-xl p-3 border border-amber-500/35 bg-amber-500/10 text-xs text-[var(--text-secondary)] space-y-1">
                  <div className="font-bold flex items-center gap-1.5 text-[var(--c-fat)]">
                    <KaloriumIcon name="utochnit" className="interface-icon-warning w-4 h-4" />
                    {isPhoto ? 'Позиции без расчёта' : 'Нужно небольшое уточнение'}
                  </div>
                  {!errorMsg && <p>{result.clarificationQuestion}</p>}
                  {Boolean(result.unresolvedItems?.length) && (
                    <ul className="space-y-2 pt-1" aria-label="Продукты, которые нужно уточнить">
                      {result.unresolvedItems?.map(({ name, location, reason }, index) => (
                        <li key={index} className="border-t border-amber-500/20 pt-2">
                          <strong className="text-[var(--text-primary)]">{name}</strong>
                          {location && <span> · {location}</span>}
                          <p>{reason === 'identification'
                            ? 'Уточните вид продукта или способ приготовления.'
                            : reason === 'portion'
                              ? 'Укажите вес съедобной порции.'
                              : 'В каталоге нет точного совпадения. Уточните название или данные с этикетки.'}</p>
                          {isPhoto && (
                            <button type="button" className="assistant-photo-clarify" onClick={() => clarifyProduct(name, location)}>
                              {reason === 'portion' ? 'Указать вес' : 'Уточнить продукт'}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {canRetryAnalysis && !errorMsg && (
                    <button type="button" className="assistant-clarify-trigger mt-2" onClick={retryAnalysis}>
                      {result.isLocalFallback && aiStatus.configured && !isPhoto ? 'Уточнить с ассистентом' : 'Проверить ещё раз'}
                    </button>
                  )}
                </div>
              )}
              {draftItems.length > 0 && (needsPortionReview || (result.needsClarification && !showUnresolved)) && (
                <div className="rounded-xl p-3 border border-amber-500/35 bg-amber-500/10 text-xs text-[var(--text-secondary)] space-y-1">
                  <div className="font-bold flex items-center gap-1.5 text-[var(--c-fat)]">
                    <KaloriumIcon name="utochnit" className="interface-icon-warning w-4 h-4" />
                    Проверьте продукты и вес порций
                  </div>
                  {result.needsClarification && !showUnresolved && canRetryAnalysis && !errorMsg && (
                    <button type="button" className="assistant-clarify-trigger mt-2" onClick={retryAnalysis}>
                      Проверить ещё раз
                    </button>
                  )}
                </div>
              )}

              <LabAdvice advice={describedFoodAdvice} />

              {draftItems.length > 0 && (
                <div className="space-y-2.5">
                  <div className="assistant-result-heading">
                    <div className="flex items-center gap-2 min-w-0">
                      <h4>Распознанные продукты</h4>
                      {isRefiningLoading && (
                        <span className="assistant-updating-pill">Обновляем…</span>
                      )}
                    </div>
                    <span className="assistant-portion-total mono">
                      {draftItems.reduce((sum, item) => sum + item.grams, 0)} г · {draftItems.reduce((sum, item) => sum + item.kcal, 0)} ккал
                    </span>
                  </div>

                  {draftItems.map((item, idx) => (
                    <div
                      key={`draft-${idx}`}
                      className="assistant-draft"
                    >
                      <div className="assistant-draft-heading">
                          <FoodArt iconKey={item.iconKey} imageUrl={item.imageUrl} size="sm" alt={item.name} />
                          <div className="min-w-0">
                            <h5 className="font-bold text-sm text-[var(--text-primary)] leading-snug break-words">{item.name}</h5>
                            {(item.estimateSource || item.photoLocation) && (
                              <div className="assistant-photo-meta">
                                {item.estimateSource && <span className="assistant-estimate-tag">{ESTIMATE_LABEL[item.estimateSource]}</span>}
                                {item.photoLocation && <span>{item.photoLocation}</span>}
                              </div>
                            )}
                            <div className="text-[11px] text-[var(--text-muted)] mt-1 flex flex-wrap items-center gap-1.5">
                              <span>
                                {item.estimateSource ? 'На 100 г' : item.nutritionReference ? 'Справочник · на 100 г' : 'Каталог · на 100 г'} · <strong className="mono text-[var(--text-secondary)]">{item.kcalPer100} ккал</strong>
                              </span>
                              {item.stores && item.stores.length > 0 && (
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-[var(--accent-soft)] text-[var(--accent-ink)] border border-[var(--accent-border)]">
                                  {item.stores.slice(0, 2).join(' · ')}
                                </span>
                              )}
                            </div>
                            {item.portionNote && (
                              <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 leading-snug break-words">
                                {item.portionNote}
                              </div>
                            )}
                            <div className="macro-pills assistant-macro-row" aria-label="Белки, жиры и углеводы на 100 г">
                              <span className="macro-chip p">
                                Б <strong>{item.proteinPer100}</strong>
                              </span>
                              <span className="macro-chip f">
                                Ж <strong>{item.fatPer100}</strong>
                              </span>
                              <span className="macro-chip c">
                                У <strong>{item.carbsPer100}</strong>
                              </span>
                            </div>
                            {item.nutritionReference && (
                              <p className="mt-1 text-[11px] leading-snug text-[var(--text-secondary)]">
                                <a href={item.nutritionReference.url} target="_blank" rel="noreferrer" className="underline">
                                  {item.nutritionReference.label}
                                </a>
                                {item.isNewReference && ' · Добавится в базу при сохранении'}
                              </p>
                            )}
                          </div>
                          <button type="button" className="del-btn danger" aria-label={`Убрать ${item.name}`}
                            onClick={() => {
                              setDraftItems((prev) => prev.filter((_, i) => i !== idx))
                              setManualSaved(false)
                            }}>
                            <KaloriumIcon name="zakryt" className="w-3.5 h-3.5" />
                          </button>
                      </div>

                      <div className="assistant-portion">
                        <label className="assistant-weight">
                          <span>Вес порции</span>
                          <input type="number" min={1} inputMode="numeric"
                            aria-label={`Вес порции, г — ${item.name}`}
                            value={item.grams} onFocus={(event) => event.currentTarget.select()}
                            onChange={(event) => updateDraftGrams(idx, Number(event.target.value))}
                            className="bio-input mono assistant-grams" />
                          <span>г</span>
                        </label>
                        <div className="assistant-portion-totals">
                          <strong className="mono text-[var(--accent-ink)] shrink-0">
                            {item.kcal} ккал
                          </strong>
                          <div className="macro-pills assistant-macro-row" style={{ marginTop: 0 }}>
                            <span className="macro-chip p">
                              Б <strong>{item.protein}</strong> г
                            </span>
                            <span className="macro-chip f">
                              Ж <strong>{item.fat}</strong> г
                            </span>
                            <span className="macro-chip c">
                              У <strong>{item.carbs}</strong> г
                            </span>
                          </div>
                        </div>
                      </div>

                      <LabAdvice advice={evaluateFoodAgainstHealth(item, profile)} />

                      {item.alternatives && item.alternatives.length > 1 && (
                        <details className="assistant-alternatives">
                          <summary>
                            <span className="assistant-alternatives-title">
                              <span>Уточнить продукт</span>
                              <span className="assistant-alternative-count">{item.alternatives.length} вар.</span>
                            </span>
                            <KaloriumIcon name="raskryt" className="w-4 h-4 shrink-0" />
                          </summary>
                          <p className="assistant-alternatives-note">Выберите замену для этой позиции · КБЖУ на 100 г</p>
                          <div className="assistant-alternative-list" role="group" aria-label={`Варианты для ${item.name}`}>
                            {item.alternatives.map((alt) => {
                              const selected = item.foodId ? item.foodId === alt.foodId : item.name === alt.name
                              return (
                                <button
                                  key={alt.foodId}
                                  type="button"
                                  aria-pressed={selected}
                                  onClick={() => void handleSelectAlternative(idx, alt)}
                                  className="assistant-alternative"
                                >
                                  <span className="assistant-alternative-art" aria-hidden="true">
                                    <FoodArt iconKey={alt.iconKey} imageUrl={alt.imageUrl} size="sm" alt={alt.name} />
                                  </span>
                                  <span className="assistant-alternative-name">
                                    {alt.label === alt.name || alt.label.endsWith('…') ? alt.name : alt.label}
                                    <span className="assistant-alternative-meta">
                                      Б {alt.proteinPer100} · Ж {alt.fatPer100} · У {alt.carbsPer100}
                                      {alt.stores?.[0] && ` · ${alt.stores[0]}`}
                                    </span>
                                  </span>
                                  <span className="assistant-alternative-kcal mono">{alt.kcalPer100} ккал</span>
                                  {selected && <KaloriumIcon name="podtverzhdeno" className="w-4 h-4 shrink-0" />}
                                </button>
                              )
                            })}
                          </div>
                        </details>
                      )}
                      {isPhoto && (
                        <button
                          type="button"
                          className="assistant-photo-clarify"
                          onClick={() => clarifyProduct(item.name, item.photoLocation)}
                        >
                          Уточнить название или приготовление
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* Уточнение */}
              <div className={`assistant-clarify-box pt-3 border-t border-[var(--glass-border)] space-y-2 ${clarifyListening ? 'is-listening' : ''}`}>
                {isPhoto && draftItems.length > 0 && (
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    КБЖУ и вес по фото приблизительны. Если нужно, поправьте вес или уточните продукт в его карточке.
                  </p>
                )}
                <div className="text-[11px] font-medium text-[var(--text-muted)]">
                  {draftItems.length > 0
                    ? 'Уточнить состав или добавить к этим блюдам (вес, соус, способ):'
                    : aiStatus.configured
                      ? 'Уточнить словами или голосом (вес, соус, способ приготовления):'
                      : 'Уточнить название, вес или добавить ещё блюдо словами / голосом:'}
                </div>
                <div className="assistant-clarify-row">
                  {!textOnly && speechSupported && (
                    <button
                      type="button"
                      disabled={!secureContextOk}
                      onClick={() => startVoiceDictation('clarify')}
                      className={`icon-btn assistant-clarify-mic ${
                        clarifyListening
                          ? 'bg-[var(--c-danger)] text-white border-transparent mic-pulse'
                          : !secureContextOk
                            ? 'opacity-45 cursor-not-allowed'
                            : ''
                      }`}
                      title={!secureContextOk ? 'Микрофон требует HTTPS' : clarifyListening ? 'Остановить запись' : 'Уточнить голосом'}
                      aria-label={clarifyListening ? 'Остановить запись' : 'Уточнить голосом'}
                    >
                      <KaloriumIcon name={clarifyListening ? 'ostanovit-mikrofon' : 'nadiktovat'} className="w-[18px] h-[18px]" />
                    </button>
                  )}
                  <div className={`assistant-clarify-input-wrap ${clarifyListening ? 'is-listening' : ''}`}>
                    <input
                      ref={clarifyField}
                      type="text"
                      name="kalorium-clarify-input"
                      autoComplete="off"
                      value={clarifyInput}
                      onChange={(e) => setClarifyInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleClarifySubmit()
                      }}
                      placeholder={clarifyListening ? 'Говорите…' : draftItems.length > 0 ? 'Напр.: на воде, +10 г масла' : 'Вес, способ или добавка…'}
                      className="bio-input assistant-clarify-input"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={loading || !clarifyInput.trim()}
                    onClick={() => void handleClarifySubmit()}
                    className="pill-btn assistant-clarify-submit"
                  >
                    {isRefiningLoading ? 'Уточняем…' : 'Уточнить'}
                  </button>
                </div>
              </div>
              </div>

              {isRefiningLoading && (
                <AnalyzingBanner
                  title="Уточняем состав и вес…"
                  subtitle="Пересчитываем КБЖУ — текущие блюда пока закреплены для просмотра"
                  queuePosition={activeJob?.status === 'queued' ? activeJob.queuePosition : undefined}
                  onRunInBackground={handleModalClose}
                />
              )}

            </section>
          )}
        </div>
        {showDiaryAction && (
          <div className="assistant-diary-actions" aria-busy={saving}>
            {saveError && <p className="assistant-save-error" role="alert">{saveError}</p>}
            <div className="assistant-diary-actions-row">
              {!recorded && <select aria-label="Приём пищи" className="bio-select assistant-meal-select"
                disabled={saving || loading} value={chosenMeal}
                onChange={(event) => {
                  const meal = event.target.value as MealType
                  setMealChoice(meal)
                  changeChosenMeal(meal)
                }}>
                {Object.entries(MEAL_LABELS).map(([meal, label]) => <option key={meal} value={meal}>{label}</option>)}
              </select>}
              {recorded && (
                <span role="status" className="assistant-saved">
                  <KaloriumIcon name="podtverzhdeno" className="w-4 h-4 shrink-0" />
                  Записано в «{MEAL_LABELS[chosenMeal]}»
                </span>
              )}
              <button
                type="button"
                className="pill-btn accent assistant-record"
                disabled={saving || loading}
                onClick={() => {
                  if (recorded && otherDraftMode) switchMode(otherDraftMode)
                  else if (recorded) handleModalClose()
                  else if (isBarcode) void saveBarcodeToDiary()
                  else void handleSaveManualOrUpdated()
                }}
              >
                {diaryAction}
              </button>
            </div>
            {!isBarcode && !recorded && Boolean(result?.unresolvedItems?.length) && (
              <p className="assistant-diary-note">Будут записаны позиции с рассчитанными КБЖУ.</p>
            )}
          </div>
        )}
      </dialog>
  )
}
