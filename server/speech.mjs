export function getSpeechServiceUrl() {
  return (process.env.WHISPER_ASR_URL || '').trim()
}

const audioTypes = {
  wav: 'audio/wav',
  webm: 'audio/webm',
  mp4: 'audio/mp4',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
}

export async function transcribeWithWhisper(serviceUrl, { audioBase64, format }) {
  const mimeType = Object.hasOwn(audioTypes, format) ? audioTypes[format] : null
  const audio = Buffer.from(audioBase64, 'base64')
  if (!mimeType || audio.length < 44 || !/^[a-z0-9+/]+={0,2}$/i.test(audioBase64)) {
    throw Object.assign(new Error('Не удалось прочитать запись. Продиктуйте фразу ещё раз.'), { statusCode: 400 })
  }
  const url = new URL('/asr', serviceUrl)
  url.search = new URLSearchParams({
    language: 'ru', output: 'json', vad_filter: 'true',
    initial_prompt: 'Дневник питания. На завтрак, на обед, на ужин, на перекус. Пельмени жареные, курица запечённая, яйца варёные, овощи тушёные, овсяная каша. Вес порции в граммах и количество штук.',
  }).toString()
  const form = new FormData()
  form.append('audio_file', new Blob([audio], { type: mimeType }), `voice.${format}`)
  const signal = AbortSignal.timeout(25000)
  const startedAt = Date.now()
  try {
    const response = await fetch(url, { method: 'POST', body: form, signal, redirect: 'error' })
    if (response.status === 400 || response.status === 413) {
      throw Object.assign(new Error('Не удалось прочитать запись. Продиктуйте фразу ещё раз.'), { statusCode: 400 })
    }
    if (!response.ok) throw new Error('Сервис распознавания речи недоступен')
    const result = await response.json()
    if (typeof result.text !== 'string') throw new Error('Некорректный ответ сервиса речи')
    return {
      text: result.text.replace(/\s+/g, ' ').trim(),
      providerUsage: {
        tokens: {},
        meta: { action: 'voice_transcribe', model: 'faster-whisper', latencyMs: Date.now() - startedAt, summary: 'Расшифровка диктовки' },
      },
    }
  } catch (error) {
    if (error.statusCode === 400) throw error
    throw Object.assign(
      new Error(signal.aborted ? 'Распознавание речи заняло слишком много времени. Повторите короткую фразу.' : 'Сервис распознавания речи сейчас недоступен. Попробуйте ещё раз или введите блюдо текстом.'),
      { statusCode: signal.aborted ? 504 : 503, latencyMs: Date.now() - startedAt },
    )
  }
}
