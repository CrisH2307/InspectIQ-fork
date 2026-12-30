import { useState, useSyncExternalStore } from 'react'
import { needsLabel } from '../shared/compare.ts'
import type { Decision, Inspection, Item, Phase } from '../shared/types.ts'
import { createDrafts } from './drafts.ts'

export class ApiError extends Error {
  status: number
  missing: string[]
  constructor(message: string, status: number, missing: string[] = []) {
    super(message)
    this.status = status
    this.missing = missing
  }
}

async function api<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, {
      method,
      signal,
      headers: body === undefined ? undefined : { 'content-type': body instanceof Blob ? body.type || 'application/octet-stream' : 'application/json' },
      body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
    })
  } catch {
    throw new ApiError('Could not reach the server. Check the connection, then try again.', 0)
  }
  if (res.status === 204) return undefined as T
  // Null is a real answer: there is no inspection yet. An unreadable one must not look like it.
  const data = await res.json().catch(() => undefined)
  if (!res.ok || data === undefined) throw new ApiError(data?.error ?? `The server could not do that (error ${res.status}). Try again.`, res.status, data?.missing)
  return data as T
}

export interface PickedPhoto { file: File; source: string; simulated: boolean }
export interface Upload { /** The apartment on screen when the photo was picked. A retry must not land in another one. */ inspectionId: string; /** The photo it takes the place of, if any. */ replaces: string | null; file: File; url: string; source: string; simulated: boolean; error: string | null; /** The server never answered, so sending it again may work. */ unsent?: boolean }
interface AiRun { kind: 'suggest' | 'photo-check'; id: number; done: number; total: number; stopping: boolean }

export const state = {
  /** undefined until the first answer from the server. */
  inspection: undefined as Inspection | null | undefined,
  loadError: null as string | null,
  online: true,
  /** Deleted photos whose files are still on the server's disk. Null when the server could not check. */
  photosLeft: 0 as number | null,
  ai: null as { ready: boolean; model: string; problem: string | null } | null,
  run: null as AiRun | null,
  /** Requests that failed outright, by `kind/item id`. */
  aiErrors: new Map<string, string>(),
  /** Photos being sent or waiting for a retry, by `item id/phase`. */
  uploads: new Map<string, Upload>(),
  /** Photos chosen from a file but not added yet, by `item id/phase`. They outlive the screen that chose them. */
  picks: new Map<string, PickedPhoto>(),
}

let version = 0
const listeners = new Set<() => void>()
function emit() {
  version++
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Re-renders the caller on every change. One small inspection makes finer tracking pointless. */
export function useStore() {
  useSyncExternalStore(subscribe, () => version)
  return state
}

const find = (id: number) => state.inspection?.items.find(i => i.id === id)
export const inspectionKey = (i: Inspection) => `inspectiq/${i.id}`

export const drafts = createDrafts({
  // Reading window.localStorage can throw when storage is blocked, so it is only touched inside the guarded calls.
  storage: { getItem: k => localStorage.getItem(k), setItem: (k, v) => localStorage.setItem(k, v) },
  item: find,
  changed: emit,
  // A hung connection has to end as "Not saved" with a retry.
  save: async (id, entry) => apply(await api<Item>('PUT', `/items/${id}/move-out`, { ...entry, inspectionId: state.inspection?.id, basedOn: find(id)?.moveOut.updatedAt ?? null }, AbortSignal.timeout(15_000))),
})

/** Has the server retry any photo file it could not delete, and shows how many are left. */
export async function cleanUp() {
  try {
    const { photosLeft } = await api<{ photosLeft: number | null }>('POST', '/cleanup')
    if (photosLeft !== state.photosLeft) { state.photosLeft = photosLeft; emit() }
  } catch { /* The connection strip already says so. */ }
}

/** Shows an inspection. When it is another one, nothing typed, picked or asked for the old one may stay on this device. */
function show(next: Inspection | null) {
  const isOther = state.inspection?.id !== next?.id || state.inspection === undefined
  state.inspection = next
  if (next) drafts.open(inspectionKey(next))
  if (!isOther) return
  if (!next) drafts.clear()
  if (state.run) state.run.stopping = true
  state.aiErrors.clear()
  state.picks.clear()
  for (const [key, upload] of [...state.uploads]) if (upload.inspectionId !== next?.id) dropUpload(key)
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith('inspectiq/') && !(next && key.startsWith(inspectionKey(next)))) localStorage.removeItem(key)
  } catch { /* Storage is blocked, so it holds nothing. */ }
}

let latest = 0
export async function refresh() {
  const mine = ++latest
  try {
    const inspection = await api<Inspection | null>('GET', '/inspection')
    if (mine !== latest) return
    show(inspection)
    state.loadError = null
    void cleanUp()
  } catch (e) {
    if (mine !== latest) return
    state.loadError = (e as Error).message
  }
  emit()
}

/** Shows a saved item at once. Any answer already on its way is older, so refresh() makes it void. */
function apply(item: Item): Item {
  if (state.inspection) state.inspection = { ...state.inspection, items: state.inspection.items.map(i => i.id === item.id ? item : i) }
  void refresh()
  emit()
  return item
}

function replaceInspection(inspection: Inspection) {
  show(inspection)
  void refresh()
  emit()
}

/** Sends what a lost connection left behind. A photo the server refused stays for the manager to decide on. */
function resend() {
  drafts.retry()
  for (const [key, upload] of [...state.uploads]) {
    if (!upload.error || !upload.unsent) continue
    const [id, phase] = key.split('/') as [string, Phase]
    void sendPhoto(Number(id), phase, upload)
  }
}

export function connect() {
  void refresh()
  const events = new EventSource('/api/events')
  const online = (value: boolean) => { if (state.online !== value) { state.online = value; emit() } }
  events.onopen = () => { online(true); void refresh(); resend() }
  // The contract does not say whether `change` is the event name or its data, so both work.
  events.onmessage = () => void refresh()
  events.addEventListener('change', () => void refresh())
  events.onerror = () => {
    online(false)
    // The browser reconnects by itself unless the server answered with an error.
    if (events.readyState === EventSource.CLOSED) setTimeout(connect, 5000)
  }
}

// Phones freeze background tabs, which can drop events.
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh() })
// The event stream can survive a short drop, so its reopening is not enough to notice that the connection is back.
window.addEventListener('online', () => { void refresh(); resend() })
window.addEventListener('beforeunload', e => { if (state.uploads.size || state.picks.size) e.preventDefault() })

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export async function importWorkbook(file: File, given: Record<string, string>) {
  const query = new URLSearchParams(Object.entries(given).filter(([, v]) => v.trim()))
  replaceInspection(await api('POST', `/import?${query}&inspectionId=${state.inspection?.id ?? ''}`, new Blob([file], { type: XLSX })))
}
export const importSample = async () => replaceInspection(await api('POST', '/import/sample', { inspectionId: state.inspection?.id ?? null }))
export const fillPractice = async (exceptRooms: string[]) => replaceInspection(await api('POST', '/practice', { exceptRooms, inspectionId: state.inspection?.id }))
export async function addItem(item: Pick<Item, 'room' | 'name'> & Item['moveIn']) {
  const added = await api<Item>('POST', '/items', { ...item, inspectionId: state.inspection?.id })
  await refresh()
  return added
}
export async function reset() {
  await api('POST', '/reset', { inspectionId: state.inspection?.id })
  await refresh()
}
/** Names the suggestion and photo check on screen, so the server can refuse a decision about results that have since changed. */
export async function decide(item: Item, decision: Pick<Decision, 'label' | 'urgency' | 'reason'>) {
  try {
    apply(await api<Item>('PUT', `/items/${item.id}/decision`, { ...decision, revision: item.revision, suggestionId: item.suggestion?.id ?? null, photoCheckId: item.photoCheck?.id ?? null }))
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) void refresh()
    throw e
  }
}

/** The server keeps one photo per phase and drops the old one only once the new one is stored. */
export async function sendPhoto(id: number, phase: Phase, photo: Omit<Upload, 'url' | 'error' | 'inspectionId' | 'replaces'> & Partial<Pick<Upload, 'inspectionId' | 'replaces'>>) {
  const key = `${id}/${phase}`
  const inspectionId = photo.inspectionId ?? state.inspection?.id ?? ''
  const replaces = photo.replaces !== undefined ? photo.replaces : find(id)?.photos.find(p => p.phase === phase)?.id ?? null
  const upload: Upload = { ...photo, inspectionId, replaces, url: state.uploads.get(key)?.url ?? URL.createObjectURL(photo.file), error: null, unsent: false }
  state.uploads.set(key, upload)
  emit()
  try {
    const query = new URLSearchParams({ inspectionId, replaces: replaces ?? '', phase, source: photo.source, simulated: String(photo.simulated) })
    await api('POST', `/items/${id}/photos?${query}`, photo.file)
  } catch (e) {
    if (state.uploads.get(key) !== upload) return
    state.uploads.set(key, { ...upload, error: (e as Error).message, unsent: e instanceof ApiError && e.status === 0 })
    if (e instanceof ApiError && e.status === 409) void refresh()
    return emit()
  }
  await refresh()
  dropUpload(key)
}
export function setPick(key: string, pick: PickedPhoto | null) {
  if (pick) state.picks.set(key, pick)
  else state.picks.delete(key)
  emit()
}
export const hasPick = (id: number) => (['moveIn', 'moveOut'] as const).some(phase => state.picks.has(`${id}/${phase}`))
export function dropUpload(key: string) {
  const upload = state.uploads.get(key)
  if (upload) URL.revokeObjectURL(upload.url)
  state.uploads.delete(key)
  emit()
}
export async function removePhoto(photoId: string) {
  await api('DELETE', `/photos/${photoId}`)
  await refresh()
}

export async function checkAi() {
  try {
    state.ai = await api('GET', '/ai/status')
  } catch (e) {
    state.ai = { ready: false, model: '', problem: (e as Error).message }
  }
  emit()
}

export const canSuggest = (item: Item) => needsLabel(item) && !item.suggestion && !item.decision?.label

/** The local model handles one request at a time, so every AI request goes through here. */
export async function runAi(kind: AiRun['kind'], ids: number[]) {
  if (state.run) return
  const inspectionId = state.inspection?.id
  const run: AiRun = { kind, id: 0, done: 0, total: ids.length, stopping: false }
  state.run = run
  for (const id of ids) {
    if (run.stopping) break
    const item = find(id)
    // Someone may have changed or decided it while the others ran.
    if (item && (ids.length === 1 || canSuggest(item))) {
      run.id = id
      state.aiErrors.delete(`${kind}/${id}`)
      emit()
      try {
        apply(await api<Item>('POST', `/items/${id}/${kind}`))
      } catch (e) {
        if (state.inspection?.id !== inspectionId) break
        state.aiErrors.set(`${kind}/${id}`, (e as Error).message)
        await checkAi()
        if (!state.ai?.ready) break
      }
    }
    run.done++
  }
  state.run = null
  emit()
}
export function stopAi() {
  if (state.run) state.run.stopping = true
  emit()
}

/** Whether this device holds something about the item that the server does not have yet. */
export const isUnsaved = (id: number) =>
  (drafts.get(id)?.state ?? 'saved') !== 'saved' || hasPick(id) || (['moveIn', 'moveOut'] as const).some(phase => state.uploads.has(`${id}/${phase}`))

/** Asks the server for the final report. Returns its refusal, or null when it is ready to open. */
export async function reportRefusal(): Promise<string | null> {
  const res = await fetch('/api/report').catch(() => null)
  if (res?.ok) return null
  const body = await res?.json().catch(() => null)
  return body?.error ?? 'Could not reach the server. Check the connection, then try again.'
}

/** Form text that survives a refresh. Set null once it is saved. */
export function useSticky<T>(key: string, initial: T): [T, (value: T | null) => void] {
  const [value, set] = useState<T>(() => {
    try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? initial } catch { return initial }
  })
  return [value, next => {
    set(next ?? initial)
    try {
      if (next === null) localStorage.removeItem(key)
      else localStorage.setItem(key, JSON.stringify(next))
    } catch { /* Storage is full or blocked. The form still works. */ }
  }]
}

const WIDE = matchMedia('(min-width: 60rem)')
export const isWide = () => WIDE.matches
