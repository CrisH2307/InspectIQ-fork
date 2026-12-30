import { chat } from './ollama.ts'
import type { Message } from './ollama.ts'
import { BadReply } from './validate.ts'

export const PLAIN = 'Write plain, specific, short sentences for a property manager. Never mention payment, cost, deposits, charges, liability, responsibility, the law or who should fix or replace something.'

/** JSON keeps each note inside its own quotes, and no text in it can write the closing tag. */
export const wrap = (tag: string, data: object) => `<${tag}>\n${JSON.stringify(data, null, 1).replaceAll('<', '\\u003c')}\n</${tag}>`

export const object = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties) })
export const STRING = { type: 'string' }
export const OPTIONAL = { type: ['string', 'null'] }

/** Asks once, and once more with the broken rule. A second bad reply throws BadReply. */
export async function ask<T>(model: string, messages: Message[], format: object, check: (reply: string) => T, signal?: AbortSignal): Promise<T> {
  const reply = await chat(model, messages, format, signal)
  try {
    return check(reply)
  } catch (error) {
    if (!(error instanceof BadReply)) throw error
    const retry: Message[] = [...messages, { role: 'assistant', content: reply }, { role: 'user', content: `That reply was rejected: ${error.message}. Answer again and follow every rule.` }]
    return check(await chat(model, retry, format, signal))
  }
}
