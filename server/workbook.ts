import { Worker } from 'node:worker_threads'
import { UserError } from './store.ts'

export type TabReply = { rows: unknown[][] | null } | { problem: string }

export const MAX_WORKBOOK_KB = 500
const MEMORY_MB = 256
const TIME_LIMIT_MS = 5_000
const MAX_WAITING = 8

const fail = (message: string) => new UserError(422, message)

/**
 * Opens one tab and leaves the others unread. Capitals and spaces in its name do not matter. Null when there is no such tab.
 * It runs in its own thread with its own memory, so a workbook made to use everything up stops that thread and not the server.
 */
export const openTab = (file: Buffer, name: string) => ask(file, name, false)

/** Whether a tab exists and has anything in it. Its text never leaves the worker. */
export const isFilled = async (file: Buffer, name: string) => !!(await ask(file, name, true))?.length

// One workbook at a time, so many uploads together use no more memory than one.
let last: Promise<unknown> = Promise.resolve()
let waiting = 0

async function ask(file: Buffer, name: string, onlyWhetherFilled: boolean): Promise<unknown[][] | null> {
  if (waiting >= MAX_WAITING) throw new UserError(503, 'Other workbooks are still being read. Try again in a moment.')
  waiting++
  const reply = last.then(() => run(file, name, onlyWhetherFilled)).finally(() => { waiting-- })
  last = reply.catch(() => {})
  return reply
}

async function run(file: Buffer, name: string, onlyWhetherFilled: boolean): Promise<unknown[][] | null> {
  if (file.length > MAX_WORKBOOK_KB * 1024) throw fail(`Workbooks can be up to ${MAX_WORKBOOK_KB} KB. Remove pictures and other tabs, then try again.`)
  const worker = new Worker(new URL('./workbook-worker.ts', import.meta.url), {
    workerData: { file: new Uint8Array(file), name, onlyWhetherFilled }, resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB },
  })
  const tooMuch = fail('This workbook is too large to read. Keep only the inspection tabs and try again.')
  let timer: NodeJS.Timeout | undefined
  try {
    const reply = await new Promise<TabReply>((resolve, reject) => {
      timer = setTimeout(() => reject(tooMuch), TIME_LIMIT_MS)
      worker.once('message', resolve)
      worker.once('error', error => reject((error as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY' ? tooMuch : error))
      worker.once('exit', () => reject(tooMuch))
    })
    if ('problem' in reply) throw fail(reply.problem)
    return reply.rows
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}
