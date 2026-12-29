import { Router } from 'express'

/** Every route the app serves. docs/contract.md describes the full set. */
export const api = Router()

api.get('/health', (_req, res) => {
  res.json({ ok: true })
})
