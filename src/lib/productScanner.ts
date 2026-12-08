/// <reference types="vite/client" />

import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'
import { getProductCode } from './productCode'

prepareZXingModule({ overrides: { locateFile: () => wasmUrl } })

export async function scanProductCode(image: ImageData | File) {
  const codes = await readBarcodes(image, {
    formats: ['EANUPC', 'QRCode', 'DataMatrix'],
    maxNumberOfSymbols: 4,
  })
  for (const { text, format } of codes) {
    const code = getProductCode(text, format)
    if (code) return { code, unrecognized: false }
  }
  return { code: null, unrecognized: codes.length > 0 }
}
