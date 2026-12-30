/** Talks to the local Ollama server. Every error message is a sentence the manager can act on. */

const REPLY_TIMEOUT = 180_000 // the first call after a model switch loads several GB
const STATUS_TIMEOUT = 3_000
const NOT_RUNNING = 'Ollama is not running. Start it with: ollama serve'

export interface Message {
  role: 'system' | 'user' | 'assistant'
  content: string
  images?: string[]
}

// Read on every call so the eval runner can switch models.
export const modelName = () => process.env.AI_MODEL || 'qwen3.5:9b'
const endpoint = (path: string) => new URL(path, process.env.OLLAMA_URL || 'http://127.0.0.1:11434')
const notPulled = (model: string) => `The model ${model} is not downloaded. Get it with: ollama pull ${model}`

// The GPU handles one request at a time, so calls wait for the one before them.
let last: Promise<unknown> = Promise.resolve()

export function chat(model: string, messages: Message[], format: object, signal?: AbortSignal): Promise<string> {
  const reply = last.then(() => send(model, messages, format, signal))
  last = reply.catch(() => {})
  return reply
}

async function send(model: string, messages: Message[], format: object, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(REPLY_TIMEOUT)
  try {
    const response = await fetch(endpoint('/api/chat'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // num_predict stops a reply that never ends. A cut-off reply is invalid JSON and is retried.
      body: JSON.stringify({ model, messages, format, stream: false, think: false, options: { temperature: 0, num_ctx: 8192, num_predict: 2000 } }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (response.status === 404) throw new Error(notPulled(model))
    if (!response.ok) throw new Error(`Ollama returned an error (${response.status}). Try again, or restart Ollama.`)
    const body = await response.json() as { message?: { content?: unknown } } | null
    return String(body?.message?.content ?? '')
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw new Error('The AI took too long to answer. Try again.', { cause: error })
    // fetch reports a refused or dropped connection as a TypeError.
    if (error instanceof TypeError) throw new Error(NOT_RUNNING, { cause: error })
    if (error instanceof SyntaxError) throw new Error('Ollama sent an answer that could not be read. Try again, or restart Ollama.', { cause: error })
    throw error
  }
}

export async function aiStatus(): Promise<{ ready: boolean; model: string; problem: string | null }> {
  const model = modelName()
  try {
    const response = await fetch(endpoint('/api/tags'), { signal: AbortSignal.timeout(STATUS_TIMEOUT) })
    if (!response.ok) throw new Error(`status ${response.status}`)
    const { models } = await response.json() as { models: { name: string }[] }
    const pulled = models.some(m => m.name === model || m.name === `${model}:latest`)
    return { ready: pulled, model, problem: pulled ? null : notPulled(model) }
  } catch {
    return { ready: false, model, problem: NOT_RUNNING }
  }
}
