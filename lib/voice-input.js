// Loaded only when the host provides DSH Voice Input.
import { SpeechTranscriptionError } from '@deepseek-ai/dsh-experimental-speech-to-text'
import { validateWave } from '@deepseek-ai/dsh-experimental-speech-to-text/wave'

const ID = 'mimo-v2.5-asr'
const LANGUAGES = ['auto', 'zh', 'en']
const LIMITS = {
  timeoutMs: 120_000,
  maxRequestBytes: 4 * 1024 * 1024,
  maxDurationSeconds: 120,
  maxBase64Bytes: 10 * 1024 * 1024,
  maxResponseBytes: 64 * 1024,
}

const STATUS_FAILURES = new Map([
  [400, 'invalid-audio'],
  [401, 'api-key-invalid'],
  [402, 'quota-exceeded'],
  [403, 'api-key-invalid'],
  [404, 'service-unavailable'],
  [408, 'timeout'],
  [413, 'invalid-audio'],
  [421, 'service-error'],
  [429, 'rate-limited'],
  [503, 'rate-limited'],
  [504, 'timeout'],
])

const QUOTA_HINT = /quota|credit|额度|余额|insufficient|exhaust/i

/** Host-owned readiness derived from the configured credential reference; no network call is made. */
class Readiness {
  constructor(inspection) {
    this.inspection = inspection
    this.state = { phase: 'unavailable', reason: 'sign-in-required' }
    this.listeners = new Set()
    this.generation = 0
    this.closed = false
  }

  snapshot() { return this.state }

  subscribe(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  prepare() { void this.refresh() }

  async cancel() {}

  async refresh() {
    const generation = ++this.generation
    let next
    try { next = await this.inspection() } catch {
      next = { phase: 'failed', message: 'MiMo credential lookup failed' }
    }
    if (generation !== this.generation || this.closed) return
    this.state = next
    for (const listener of this.listeners) listener()
  }

  dispose() {
    this.closed = true
    this.listeners.clear()
  }
}

// A standalone recognizer may still own this id during a hot migration.
// Wait only while it is occupied; cancel the subscription when this scope unloads.
export function mountVoiceInput(ctx, getConfig) {
  const speech = ctx.speechToText
  const occupied = () => speech.listProviders().some(p => p.id === ID)
  let readiness
  if (!occupied()) readiness = register(ctx, getConfig)
  else if (speech.follow) {
    const controller = new AbortController()
    ctx.effect(() => () => controller.abort())
    async function waitForRelease() {
      for await (const _ of speech.follow(controller.signal)) {
        if (controller.signal.aborted) return
        if (!occupied()) {
          readiness = register(ctx, getConfig)
          return
        }
      }
    }
    void waitForRelease().catch(() => {
      if (!controller.signal.aborted) console.warn('MiMo voice input: provider handover failed')
    })
  }
  return {
    refresh: () => readiness?.prepare(),
    phase: () => readiness?.snapshot().phase ?? 'external',
  }
}

function register(ctx, getConfig) {
  const readiness = new Readiness(async () => {
    const { apiKey } = await getConfig()
    return apiKey ? { phase: 'ready' } : { phase: 'unavailable', reason: 'sign-in-required' }
  })
  ctx.effect(() => () => readiness.dispose())
  const refresh = () => { void readiness.refresh() }
  ctx.on('credentials/reference-updated', ref => {
    if (String(ref).startsWith('XIAOMI_')) refresh()
  })
  ctx.effect(() => ctx.speechToText.register({
    info: { id: ID, name: 'MiMo ASR', location: 'cloud', languages: [...LANGUAGES] },
    preparation: readiness,
    transcribe: (input, signal) => transcribe(getConfig, input, signal),
  }))
  refresh()
  // The credentials store can finish loading after the recognizer.
  ctx.inject(['credentials'], scope => {
    refresh()
    scope.effect(() => refresh)
  })
  return readiness
}

class ResponseTooLarge extends Error {}

async function transcribe(getConfig, input, signal) {
  const options = LIMITS
  const started = performance.now()
  signal.throwIfAborted()

  let seconds
  try { seconds = validateWave(input.audio, options.maxDurationSeconds) } catch (error) {
    throw new SpeechTranscriptionError('invalid-audio', error instanceof Error ? error.message : String(error), { cause: error })
  }
  if (input.audio.byteLength > options.maxRequestBytes) {
    throw new SpeechTranscriptionError('invalid-audio', `Recording is ${input.audio.byteLength} bytes; the provider accepts at most ${options.maxRequestBytes}`)
  }
  const audioBase64 = Buffer.from(input.audio.buffer, input.audio.byteOffset, input.audio.byteLength).toString('base64')
  if (audioBase64.length > options.maxBase64Bytes) {
    throw new SpeechTranscriptionError('invalid-audio', `Base64 audio is ${audioBase64.length} bytes; MiMo accepts at most ${options.maxBase64Bytes}`)
  }

  let cfg
  try { cfg = await getConfig() } catch {
    throw new SpeechTranscriptionError('service-error', 'MiMo credential lookup failed')
  }
  if (!cfg.apiKey) throw new SpeechTranscriptionError('sign-in-required', 'MiMo API key required')
  signal.throwIfAborted()

  const language = LANGUAGES.includes(input.language) && input.language !== 'auto' ? input.language : 'auto'
  const body = Buffer.from(JSON.stringify({
    model: cfg.asrModel,
    messages: [{
      role: 'user',
      content: [{
        type: 'input_audio',
        input_audio: { data: `data:audio/wav;base64,${audioBase64}` },
      }],
    }],
    asr_options: { language },
  }), 'utf8')

  const outcome = await attemptTranscription({
    endpoint: cfg.baseUrl.replace(/\/+$/, '') + '/chat/completions',
    apiKey: cfg.apiKey,
    body,
    timeoutMs: options.timeoutMs,
    maxResponseBytes: options.maxResponseBytes,
  }, signal)

  if (outcome.kind === 'text') {
    return { text: outcome.text, audioSeconds: seconds, inferenceSeconds: (performance.now() - started) / 1000 }
  }
  throw new SpeechTranscriptionError(outcome.code, `MiMo ASR failed: ${outcome.diagnostic}`)
}

async function attemptTranscription(request, signal) {
  const timeout = AbortSignal.timeout(request.timeoutMs)
  const combined = AbortSignal.any([signal, timeout])
  const interrupted = (error) => {
    signal.throwIfAborted()
    if (timeout.aborted) return { kind: 'failed', code: 'timeout', diagnostic: `no response within ${request.timeoutMs} ms` }
    return { kind: 'failed', code: 'service-unavailable', diagnostic: 'request failed' }
  }
  let response
  try {
    response = await fetch(request.endpoint, {
      method: 'POST',
      body: request.body,
      redirect: 'error',
      signal: combined,
      headers: {
        'content-type': 'application/json',
        'api-key': request.apiKey,
      },
    })
  } catch (error) { return interrupted(error) }

  let text
  try { text = await readBounded(response, request.maxResponseBytes) } catch (error) {
    if (error instanceof ResponseTooLarge) return { kind: 'failed', code: 'service-error', diagnostic: error.message }
    return interrupted(error)
  }
  return classify(response.status, text)
}

async function readBounded(response, limit) {
  const chunks = []
  let total = 0
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength
    if (total > limit) throw new ResponseTooLarge(`response exceeds ${limit} bytes`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function classify(status, text) {
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  if (status === 200) {
    const content = json?.choices?.[0]?.message?.content
    return typeof content === 'string'
      ? { kind: 'text', text: content }
      : { kind: 'failed', code: 'service-error', diagnostic: 'recognition result is invalid' }
  }
  if (status === 429 && QUOTA_HINT.test(text)) {
    return { kind: 'failed', code: 'quota-exceeded', diagnostic: 'HTTP 429' }
  }
  return { kind: 'failed', code: STATUS_FAILURES.get(status) ?? 'service-error', diagnostic: `HTTP ${status}` }
}
