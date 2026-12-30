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
class NotLocal extends Error {}
/** Notes and photos go here, so it has to be this computer. */
function endpoint(path: string) {
  const url = new URL(path, process.env.OLLAMA_URL || 'http://127.0.0.1:11434')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new NotLocal('OLLAMA_URL points to another computer. The AI only runs on this one, for example http://127.0.0.1:11434.')
  return url
}
/**
 * Says why this model cannot be used, or null. Ollama can also pass requests on to models on other computers. It marks those in
 * its own list, which is all this app can go by.
 */
async function modelProblem(model: string, signal: AbortSignal): Promise<string | null> {
  const response = await fetch(endpoint('/api/tags'), { redirect: 'error', signal })
  if (!response.ok) throw new Error(`Ollama returned an error (${response.status}). Try again, or restart Ollama.`)
  const { models } = await response.json() as { models: { name: string; remote_host?: string; remote_model?: string }[] }
  const found = models.find(m => m.name === model || m.name === `${model}:latest`)
  if (!found) return notPulled(model)
  return found.remote_host || found.remote_model ? `The model ${model} runs on another computer. Notes and photos stay on this one, so choose a downloaded model.` : null
}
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
    const problem = await modelProblem(model, signal ? AbortSignal.any([signal, timeout]) : timeout)
    if (problem) throw new Error(problem)
    const response = await fetch(endpoint('/api/chat'), {
      method: 'POST',
      redirect: 'error',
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
    const problem = await modelProblem(model, AbortSignal.timeout(STATUS_TIMEOUT))
    return { ready: !problem, model, problem }
  } catch (error) {
    return { ready: false, model, problem: error instanceof NotLocal ? error.message : NOT_RUNNING }
  }
}
