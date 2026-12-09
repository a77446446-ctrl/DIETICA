export const SPEECH_PAUSE_MS = 1400

export function createSpeechPauseDetector() {
  let startedAt: number | undefined
  let sampledAt: number | undefined
  let soundStartedAt: number | undefined
  let lastSpeechAt: number | undefined
  let noiseFloor = 0.0025

  return (level: number, now: number): boolean => {
    startedAt ??= now
    const elapsed = Math.min(now - (sampledAt ?? now), 50)
    sampledAt = now

    // Фоновый шум поднимает порог постепенно. Короткий щелчок не продлевает запись.
    const continuingSpeech = lastSpeechAt !== undefined && now - lastSpeechAt < 120
    const speechLevel = Math.max(0.005, noiseFloor * (continuingSpeech ? 1.65 : 2.4))
    noiseFloor = Math.min(Math.max(0.002, level), noiseFloor + elapsed * 0.000035)
    if (level >= speechLevel) {
      soundStartedAt ??= now
      if (continuingSpeech || now - soundStartedAt >= 65) lastSpeechAt = now
    } else {
      soundStartedAt = undefined
    }

    return lastSpeechAt === undefined
      ? now - startedAt >= 6000 && soundStartedAt === undefined
      : now - lastSpeechAt >= SPEECH_PAUSE_MS
  }
}
