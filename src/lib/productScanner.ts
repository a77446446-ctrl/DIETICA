/// <reference types="vite/client" />

import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'
import { getProductCode } from './productCode'

prepareZXingModule({ overrides: { locateFile: () => wasmUrl } })

let nativeDetectorPromise: Promise<{ detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string; format?: string }>> } | null> | null = null

function getNativeBarcodeDetector() {
  if (nativeDetectorPromise) return nativeDetectorPromise
  nativeDetectorPromise = (async () => {
    const Detector = (globalThis as any).BarcodeDetector
    if (typeof Detector !== 'function') return null
    try {
      const wanted = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'qr_code', 'data_matrix']
      const supported = typeof Detector.getSupportedFormats === 'function'
        ? await Detector.getSupportedFormats()
        : wanted
      const formats = wanted.filter((fmt) => !Array.isArray(supported) || supported.includes(fmt))
      if (formats.length === 0) return null
      return new Detector({ formats })
    } catch {
      return null
    }
  })()
  return nativeDetectorPromise
}

function mapNativeFormat(format?: string): string {
  const f = String(format || '').toLowerCase()
  if (f === 'qr_code') return 'QRCode'
  if (f === 'data_matrix') return 'DataMatrix'
  return f
}

export async function scanProductCodeFromVideo(video: HTMLVideoElement) {
  const detector = await getNativeBarcodeDetector()
  if (!detector) return { code: null, unrecognized: false, usedNative: false }
  try {
    const detected = await detector.detect(video)
    for (const item of detected) {
      const raw = String(item.rawValue || '').trim()
      if (!raw) continue
      const code = getProductCode(raw, mapNativeFormat(item.format))
      if (code) return { code, unrecognized: false, usedNative: true }
    }
    return { code: null, unrecognized: detected.length > 0, usedNative: true }
  } catch {
    return { code: null, unrecognized: false, usedNative: false }
  }
}

export async function scanProductCode(image: ImageData | File) {
  const detector = await getNativeBarcodeDetector()
  if (detector) {
    try {
      const detected = await detector.detect(image)
      for (const item of detected) {
        const raw = String(item.rawValue || '').trim()
        if (!raw) continue
        const code = getProductCode(raw, mapNativeFormat(item.format))
        if (code) return { code, unrecognized: false }
      }
    } catch {
      // Переходим к ZXing
    }
  }
  const codes = await readBarcodes(image, {
    formats: ['EANUPC', 'QRCode', 'DataMatrix'],
    maxNumberOfSymbols: 4,
    tryHarder: true,
    tryRotate: true,
    tryInvert: true,
  })
  for (const { text, format } of codes) {
    const code = getProductCode(text, format)
    if (code) return { code, unrecognized: false }
  }
  return { code: null, unrecognized: codes.length > 0 }
}
