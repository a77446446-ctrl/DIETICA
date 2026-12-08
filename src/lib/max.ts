type MaxMedia = 'mic' | 'camera'

interface MaxPermissionsManager {
  isInited?: boolean
  init(): Promise<unknown>
  requestAccess(permissions: [MaxMedia], reason: string): Promise<Partial<Record<MaxMedia, {
    appAccessGranted?: boolean
    systemAccessGranted?: boolean
  }>>>
}

declare global {
  interface Window {
    WebApp?: {
      initData?: string
      PermissionsManager?: MaxPermissionsManager
      openCodeReader?(fileSelect?: boolean): Promise<{ value?: string }>
    }
  }
}

export function getMaxLaunchData() {
  const fragment = new URLSearchParams(window.location.hash.slice(1))
  return fragment.get('WebAppData') || window.WebApp?.initData || ''
}

let maxBridge: Promise<void> | undefined

function loadMaxBridge() {
  maxBridge ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://st.max.ru/js/max-web-app.js'
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('Не удалось загрузить MAX Bridge'))
    document.head.append(script)
  }).catch((error) => {
    maxBridge = undefined
    throw error
  })
  return maxBridge
}

export async function requestMaxMicrophoneAccess(signal: AbortSignal) {
  return requestMaxMediaAccess('mic', signal)
}

export async function requestMaxCameraAccess(signal: AbortSignal) {
  return requestMaxMediaAccess('camera', signal)
}

export async function readMaxQrCode(signal: AbortSignal) {
  if (!getMaxLaunchData()) return null
  if (!window.WebApp?.openCodeReader) await loadMaxBridge()
  signal.throwIfAborted()
  if (!window.WebApp?.openCodeReader) throw new Error('В этом клиенте MAX сканер QR недоступен.')
  const result = await window.WebApp.openCodeReader(false)
  signal.throwIfAborted()
  return result.value || null
}

async function requestMaxMediaAccess(media: MaxMedia, signal: AbortSignal) {
  if (!getMaxLaunchData()) return false

  const device = media === 'mic' ? 'микрофон' : 'камеру'
  const appDenied = `Разрешите ${device} в MAX: Настройки → Безопасность → Мини-приложения. Затем попробуйте снова.`
  const systemDenied = `Разрешите ${device} для MAX в настройках браузера или устройства. Затем попробуйте снова.`
  const unavailable = `В этом клиенте MAX доступ к ${device === 'микрофон' ? 'микрофону' : 'камере'} недоступен.`

  if (!window.WebApp?.PermissionsManager) {
    try {
      await loadMaxBridge()
    } catch {
      throw new Error('Не удалось подключить разрешения MAX. Откройте мини-приложение заново или введите блюдо текстом.')
    }
  }
  signal.throwIfAborted()
  const permissions = window.WebApp?.PermissionsManager
  if (!permissions) throw new Error(unavailable)

  let info: Awaited<ReturnType<MaxPermissionsManager['requestAccess']>>
  try {
    if (!permissions.isInited) await permissions.init()
    signal.throwIfAborted()
    info = await permissions.requestAccess([media], media === 'mic'
      ? 'Чтобы продиктовать блюдо для дневника питания'
      : 'Чтобы сфотографировать блюдо или отсканировать код с упаковки')
  } catch (error) {
    signal.throwIfAborted()
    const code = String((error as { error?: { code?: string } } | undefined)?.error?.code ?? '')
    if (code.endsWith('app_permission_denied')) throw new Error(appDenied)
    if (code.endsWith('system_permission_denied')) throw new Error(systemDenied)
    if (code.endsWith(`${media}_not_supported`)) throw new Error(unavailable)
    throw new Error(`MAX не смог запросить доступ. Проверьте разрешение на ${device} или откройте мини-приложение заново.`)
  }
  signal.throwIfAborted()
  if (info?.[media]?.appAccessGranted === false) throw new Error(appDenied)
  if (info?.[media]?.systemAccessGranted === false) throw new Error(systemDenied)
  return true
}
