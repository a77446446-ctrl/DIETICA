function isValidGtin(code: string) {
  let sum = 0
  for (let i = 0; i < code.length; i++) {
    sum += Number(code[code.length - 1 - i]) * (i % 2 === 0 ? 1 : 3)
  }
  return sum % 10 === 0 && /[1-9]/.test(code)
}

export function getProductCode(rawValue: string, format?: string): string | null {
  const value = rawValue.trim()
  if (/^(?:\d{8}|\d{12,14})$/.test(value)) {
    if (format === 'UPCE') {
      const [system, a, b, c, d, e, f, checksum] = value
      if (value.length !== 8 || ![0, 1].includes(Number(system))) return null
      const body = f <= '2' ? `${a}${b}${f}0000${c}${d}${e}`
        : f === '3' ? `${a}${b}${c}00000${d}${e}`
          : f === '4' ? `${a}${b}${c}${d}00000${e}`
            : `${a}${b}${c}${d}${e}0000${f}`
      return `${system}${body}${checksum}`
    }
    return (format === 'QRCode' || format === 'DataMatrix') && !isValidGtin(value) ? null : value
  }

  // AI 01 содержит GTIN. Данные серии, экземпляра и подписи в поиск не передаются.
  const element = /^(?:\]d2|\]Q3|\x1d)?(?:\(01\)|01)(\d{14})/.exec(value)?.[1]
  if (element && (format === 'DataMatrix' || /^(?:\][dQ]|\(01\)|\x1d)/.test(value))) {
    return isValidGtin(element) ? element : null
  }

  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    // В GS1 Digital Link GTIN следует за сегментом /01/.
    const gtin = /\/01\/(\d{8}|\d{12,14})(?:\/|$)/.exec(url.pathname)?.[1]
    return gtin && isValidGtin(gtin) ? gtin : null
  } catch {
    return null
  }
}
