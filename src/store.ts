import { useState, useSyncExternalStore } from 'react'
import { needsLabel } from '../shared/compare.ts'
import type { Decision, Inspection, Item, Label, Phase, Urgency } from '../shared/types.ts'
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

export interface PickedPhoto {
  /** Goes along with every attempt, so the server never takes a repeat for another photo. */
  photoId: string
  file: File
  source: string
  simulated: boolean
  /** The apartment on screen when the photo was picked. It must not land in another one, however late it is sent. */
  inspectionId: string
  /** The photo on screen that it takes the place of, if any. */
  replaces: string | null
  /** `decidedAt` of the decision on screen, which adding the photo removes. */
  seenDecision: string | null
}
export interface Upload extends PickedPhoto { url: string; error: string | null; /** The server never answered, so sending it again may work. */ unsent?: boolean; /** The server said no, so sending the same again is pointless. */ refused?: boolean }
/** What the manager touched on a decision but did not confirm yet. Everything else follows the record, so an update still shows. */
export interface Choice {
  label?: Label | null
  urgency?: Urgency
  reason?: string
  /** What was last sent, and the `decidedAt` of the decision it replaces. Kept apart from what the person chose, and dropped on any further edit. */
  sent?: Pick<Decision, 'label' | 'urgency' | 'reason'> & { over: string | null }
}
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
  /** The new item being added. It outlives the form, so a reopened form cannot be changed and then lose that change. */
  adding: { busy: false, error: null as string | null },
  /** Requests that failed outright, by `kind/item id`. */
  aiErrors: new Map<string, string>(),
  /** Photos being sent or waiting for a retry, by `item id/phase`. */
  uploads: new Map<string, Upload>(),
  /** Photos chosen from a file but not added yet, by `item id/phase`. They outlive the screen that chose them. */
  picks: new Map<string, PickedPhoto>(),
  /** Decisions being made, by item id. They survive a refresh. */
  choices: new Map<number, Choice>(),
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
  storage: { getItem: k => localStorage.getItem(k), setItem: (k, v) => localStorage.setItem(k, v), removeItem: k => localStorage.removeItem(k), keys: () => Object.keys(localStorage) },
  item: find,
  changed: emit,
  // A hung connection has to end as "Not saved" with a retry.
  save: async (id, entry, basedOn, seenDecision) => {
    const inspectionId = state.inspection?.id
    try {
      return apply(await api<Item>('PUT', `/items/${id}/move-out`, { ...entry, inspectionId, basedOn, seenDecision }, AbortSignal.timeout(15_000)), inspectionId)
    } catch (e) {
      if (!(e instanceof ApiError)) throw e
      // Without the other version there is nothing to choose between, so this counts as not sent.
      const unseen = e.status === 409 && !(await refresh())
      if (e.status < 400 || unseen) retrySoon()
      throw unseen ? new ApiError('Another device changed this item, and its version could not be loaded yet.', 0) : e
    }
  },
})

/** Has the server retry any photo file it could not delete, and shows how many are left. */
export async function cleanUp() {
  try {
    const { photosLeft } = await api<{ photosLeft: number | null }>('POST', '/cleanup')
    if (photosLeft !== state.photosLeft) { state.photosLeft = photosLeft; emit() }
  } catch { /* The connection strip already says so. */ }
}

/** Reads the decisions being made from storage, where another tab may have changed them. */
function loadChoices() {
  const { inspection } = state
  try {
    const stored = (inspection?.items ?? []).flatMap(({ id }) => {
      const text = localStorage.getItem(choiceKey(inspection!, id))
      if (!text) return []
      // An unchanged choice stays the same object, which is how a decision being saved knows that nothing was changed since.
      const had = state.choices.get(id)
      return [[id, had && JSON.stringify(had) === text ? had : JSON.parse(text) as Choice] as const]
    })
    state.choices = new Map(stored)
  } catch { /* Storage is blocked. The copy in memory still works. */ }
}

type Decided = Pick<Decision, 'label' | 'urgency' | 'reason'>
const isSame = (a: Decided, b: Decided) => a.label === b.label && a.urgency === b.urgency && a.reason === b.reason

/** Lets go of what the server turns out to have, after an answer that never came. */
function settle() {
  const { inspection } = state
  if (!inspection) return
  const stored = new Set(inspection.items.flatMap(i => i.photos.map(p => p.id)))
  for (const [key, { photoId }] of [...state.uploads]) if (stored.has(photoId)) dropUpload(key)
  for (const [id, { sent }] of [...state.choices]) {
    const decision = find(id)?.decision
    if (sent && decision && decision.decidedAt !== sent.over && isSame(decision, sent)) setChoice(inspection, id, null)
  }
}

/** Shows an inspection. When it is another one, nothing typed, picked or asked for the old one may stay on this device. */
function show(next: Inspection | null) {
  const isOther = state.inspection?.id !== next?.id || state.inspection === undefined
  state.inspection = next
  if (next) drafts.open(inspectionKey(next))
  settle()
  if (!isOther) return
  if (!next) drafts.clear()
  if (state.run) state.run.stopping = true
  state.adding = { ...state.adding, error: null }
  state.aiErrors.clear()
  state.picks.clear()
  state.choices.clear()
  for (const [key, upload] of [...state.uploads]) if (upload.inspectionId !== next?.id) dropUpload(key)
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith('inspectiq/') && !(next && key.startsWith(inspectionKey(next)))) localStorage.removeItem(key)
  } catch { /* Storage is blocked, so it holds nothing. */ }
  loadChoices()
}

let latest = 0
/** Says whether this device now shows what the server has. */
export async function refresh(): Promise<boolean> {
  const mine = ++latest
  try {
    const inspection = await api<Inspection | null>('GET', '/inspection')
    if (mine !== latest) return false
    show(inspection)
    state.loadError = null
    void cleanUp()
  } catch (e) {
    if (mine !== latest) return false
    state.loadError = (e as Error).message
  }
  emit()
  return !state.loadError
}

/** Shows a saved item at once, unless its apartment was replaced meanwhile. Any answer already on its way is older, so refresh() makes it void. */
function apply(item: Item, inspectionId: string | undefined): Item {
  if (state.inspection && state.inspection.id === inspectionId) state.inspection = { ...state.inspection, items: state.inspection.items.map(i => i.id === item.id ? item : i) }
  void refresh()
  emit()
  return item
}

/** An answer that comes back after another apartment was loaded is about the old one, so it is not shown. */
async function replaceInspection(request: Promise<Inspection>) {
  const before = state.inspection?.id
  const inspection = await request
  if (state.inspection?.id === before) show(inspection)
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

const RETRIES = 3
let retries = 0
let retry: ReturnType<typeof setTimeout> | undefined
/** A request can fail after the connection is already back, when nothing else would send it again. */
function retrySoon() {
  if (retry || retries >= RETRIES) return
  retry = setTimeout(() => {
    retry = undefined
    if (!state.online) return
    retries++
    resend()
  }, 3000)
}
function reconnected() {
  retries = 0
  void refresh()
  resend()
}

export function connect() {
  void refresh()
  const events = new EventSource('/api/events')
  const online = (value: boolean) => { if (state.online !== value) { state.online = value; emit() } }
  events.onopen = () => { online(true); reconnected() }
  // The contract does not say whether `change` is the event name or its data, so both work.
  events.onmessage = () => void refresh()
  events.addEventListener('change', () => void refresh())
  events.onerror = () => {
    online(false)
    // The browser reconnects by itself unless the server answered with an error.
    if (events.readyState === EventSource.CLOSED) setTimeout(connect, 5000)
  }
}

// Only other tabs of this browser cause this event.
window.addEventListener('storage', e => {
  if (!e.key || e.key.includes('/decision/')) { loadChoices(); emit() }
  if (!e.key || e.key.includes('/draft/')) drafts.sync()
  if (!e.key || e.key.endsWith('/new-item')) emit()
})
// Phones freeze background tabs, which can drop events.
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh() })
// The event stream can survive a short drop, so its reopening is not enough to notice that the connection is back.
window.addEventListener('online', reconnected)
window.addEventListener('beforeunload', e => { if (state.uploads.size || state.picks.size) e.preventDefault() })

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export async function importWorkbook(file: File, given: Record<string, string>) {
  const query = new URLSearchParams(Object.entries(given).filter(([, v]) => v.trim()))
  await replaceInspection(api('POST', `/import?${query}&inspectionId=${state.inspection?.id ?? ''}`, new Blob([file], { type: XLSX })))
}
export const importSample = () => replaceInspection(api('POST', '/import/sample', { inspectionId: state.inspection?.id ?? null }))
export const fillPractice = (exceptRooms: string[]) => replaceInspection(api('POST', '/practice', { exceptRooms, inspectionId: state.inspection?.id }))
export function forgetNewItemError() {
  state.adding = { ...state.adding, error: null }
  emit()
}
/** Returns the added item, or null when `state.adding` says why there is none. */
export async function addItem(item: Pick<Item, 'room' | 'name'> & Item['moveIn']) {
  if (state.adding.busy) return null
  const inspectionId = state.inspection?.id
  let added: Item | null = null
  let error: string | null = null
  state.adding = { busy: true, error }
  emit()
  try {
    added = await api<Item>('POST', '/items', { ...item, inspectionId }, AbortSignal.timeout(15_000))
  } catch (e) {
    const { message, status } = e as ApiError
    // The server refuses the same item twice, so trying again after a lost or cut-off answer is safe.
    error = status >= 400 ? `Not added. ${message}` : 'No clear answer came back, so the item may have been added already. Trying again is safe. It will not be added twice.'
  }
  await refresh()
  if (added && state.inspection?.id === inspectionId) {
    try { localStorage.removeItem(newItemKey(state.inspection!)) } catch { /* Storage is blocked, so it holds nothing. */ }
  }
  state.adding = { busy: false, error: state.inspection?.id === inspectionId ? error : null }
  emit()
  return added
}
export async function reset() {
  await api('POST', '/reset', { inspectionId: state.inspection?.id })
  await refresh()
}
/** Names the suggestion and photo check on screen, so the server can refuse a decision about results that have since changed. */
export async function decide(inspection: Inspection, item: Item, decision: Decided) {
  const inspectionId = inspection.id
  const over = item.decision?.decidedAt ?? null
  const typed = state.choices.get(item.id)
  const sent: Choice | null = typed ? { ...typed, sent: { ...decision, over } } : null
  if (sent) setChoice(inspection, item.id, sent)
  // Something may have been changed again while this was being saved.
  const done = () => { if (sent && state.choices.get(item.id) === sent) setChoice(inspection, item.id, null) }
  try {
    apply(await api<Item>('PUT', `/items/${item.id}/decision`, { ...decision, revision: item.revision, suggestionId: item.suggestion?.id ?? null, photoCheckId: item.photoCheck?.id ?? null }), inspectionId)
    done()
  } catch (e) {
    const { status } = e as ApiError
    if (status === 409) void refresh()
    if (status < 400) {
      // Only the answer may be lost or cut off, so look before saying that nothing was saved.
      if (!(await refresh())) await refresh()
      const now = state.inspection?.id === inspectionId ? find(item.id)?.decision : null
      if (now && now.decidedAt !== over && isSame(now, decision)) return done()
    }
    throw e
  }
}

/** The server keeps one photo per phase and drops the old one only once the new one is stored. */
export async function sendPhoto(id: number, phase: Phase, photo: PickedPhoto) {
  const key = `${id}/${phase}`
  const { photoId, inspectionId, replaces, seenDecision } = photo
  const upload: Upload = { ...photo, url: state.uploads.get(key)?.url ?? URL.createObjectURL(photo.file), error: null, unsent: false, refused: false }
  state.uploads.set(key, upload)
  emit()
  try {
    const query = new URLSearchParams({ photoId, inspectionId, replaces: replaces ?? '', phase, source: photo.source, simulated: String(photo.simulated), seenDecision: seenDecision ?? '' })
    await api('POST', `/items/${id}/photos?${query}`, photo.file)
  } catch (e) {
    if (state.uploads.get(key) !== upload) return
    const { message, status } = e as ApiError
    const unsent = status < 400
    state.uploads.set(key, { ...upload, error: message, unsent, refused: status === 409 })
    // Shows a photo that did arrive, whose answer was lost.
    if (unsent || status === 409) void refresh()
    if (unsent) retrySoon()
    return emit()
  }
  await refresh()
  if (state.uploads.get(key) === upload) dropUpload(key)
}
/** Keeps a chosen file with what the screen showed at that moment. */
// crypto.randomUUID is missing on a phone, which reaches the app over plain HTTP.
export const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
export function pickPhoto(item: Item, phase: Phase, file: File, source: string) {
  const { simulated = false, source: given = source } = state.picks.get(`${item.id}/${phase}`) ?? {}
  setPick(`${item.id}/${phase}`, {
    photoId: newId(), file, simulated, source: given, inspectionId: state.inspection?.id ?? '',
    replaces: item.photos.find(p => p.phase === phase)?.id ?? null, seenDecision: item.decision?.decidedAt ?? null,
  })
}
export function setPick(key: string, pick: PickedPhoto | null) {
  if (pick) state.picks.set(key, pick)
  else state.picks.delete(key)
  emit()
}
const choiceKey = (inspection: Inspection, id: number) => `${inspectionKey(inspection)}/decision/${id}`
export function setChoice(inspection: Inspection, id: number, choice: Choice | null) {
  if (state.inspection?.id !== inspection.id) return
  if (choice) state.choices.set(id, choice)
  else state.choices.delete(id)
  try {
    if (choice) localStorage.setItem(choiceKey(inspection, id), JSON.stringify(choice))
    else localStorage.removeItem(choiceKey(inspection, id))
  } catch { /* Storage is full or blocked. The copy in memory still works. */ }
  emit()
}
export const uploadOf = (id: number) => state.uploads.get(`${id}/moveOut`) ?? state.uploads.get(`${id}/moveIn`)
export const failedUpload = (id: number) => (['moveIn', 'moveOut'] as const).some(phase => state.uploads.get(`${id}/${phase}`)?.error)
export const hasPick = (id: number) => (['moveIn', 'moveOut'] as const).some(phase => state.picks.has(`${id}/${phase}`))
export function dropUpload(key: string) {
  const upload = state.uploads.get(key)
  if (upload) URL.revokeObjectURL(upload.url)
  state.uploads.delete(key)
  emit()
}
export async function removePhoto(item: Item, photoId: string) {
  try {
    await api('DELETE', `/photos/${photoId}?${new URLSearchParams({ seenDecision: item.decision?.decidedAt ?? '' })}`)
  } finally {
    await refresh()
  }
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
        apply(await api<Item>('POST', `/items/${id}/${kind}`, { revision: item.revision }), inspectionId)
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
  (drafts.get(id)?.state ?? 'saved') !== 'saved' || hasPick(id) || !!uploadOf(id)

export const newItemKey = (inspection: Inspection) => `${inspectionKey(inspection)}/new-item`
/** A new item that was typed or sent, but is not known to be added. */
export function hasNewItem(inspection: Inspection): boolean {
  if (state.adding.busy || state.adding.error) return true
  try {
    return localStorage.getItem(newItemKey(inspection)) !== null
  } catch { return false }
}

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
