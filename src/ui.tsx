import { useState, type ReactNode } from 'react'
import { compare, effectiveUrgency, reviewReasons } from '../shared/compare.ts'
import type { Inspection, Item, Phase, Rating } from '../shared/types.ts'
import { drafts, dropUpload, hasPick, isUnsaved, removePhoto, reportRefusal, sendPhoto, setPick, useStore } from './store.ts'

export const RATINGS: readonly Rating[] = [1, 2, 3, 4, 5]
const WORDS = { 1: 'Unsafe', 2: 'Poor', 3: 'Fair', 4: 'Good', 5: 'Excellent' }
export const ratingText = (r: Rating | null) => r === null ? 'No rating' : `${r} ${WORDS[r]}`
export const ratingWord = (r: Rating) => WORDS[r]
export const day = (iso: string) => new Date(`${iso}T00:00`).toLocaleDateString('en-CA', { day: 'numeric', month: 'short', year: 'numeric' })
export const time = (iso: string) => new Date(iso).toLocaleString('en-CA', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
export const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

const PATHS = {
  check: 'm5 12.5 4.5 4.5L19 7.5',
  warning: 'M12 4 2.8 20h18.4L12 4Zm0 6v4.5m0 2.6v.2',
  down: 'M12 5v14m-6-6 6 6 6-6',
  up: 'M12 19V5m-6 6 6-6 6 6',
  same: 'M6 9.5h12M6 14.5h12',
  cannot: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM6.2 6.2l11.6 11.6',
  pending: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Zm0 4.5v4.5l3 2',
  camera: 'M4 8h3.5L9 5.5h6L16.5 8H20v11H4V8Zm8 2a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4Z',
  image: 'M4 5h16v14H4V5Zm0 11 4.5-4.5 4 4L15 13l5 4M15.5 9v.2',
  remove: 'M5 7h14M9.5 7V4.5h5V7M7 7l1 12.5h8L17 7',
  retry: 'M19 12a7 7 0 1 1-2.2-5.1M19 4v4h-4',
  ai: 'M11 4l1.8 5.2L18 11l-5.2 1.8L11 18l-1.8-5.2L4 11l5.2-1.8L11 4Zm7.5 11.5v5M16 18h5',
  urgent: 'M13 3 5.5 13.5H11L10 21l8-11h-5.5L13 3Z',
  practice: 'M9 4h6m-5 0v5.5L5 19.5h14L14 9.5V4M8 14.5h8',
  back: 'm14.5 5-7 7 7 7',
  next: 'm9.5 5 7 7-7 7',
  add: 'M12 5v14M5 12h14',
}
export const Icon = ({ name }: { name: keyof typeof PATHS }) =>
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} /></svg>

export function Tag({ icon, warn, children }: { icon: keyof typeof PATHS; warn?: boolean; children: ReactNode }) {
  return <span className={warn ? 'tag warn' : 'tag'}><Icon name={icon} />{children}</span>
}

export const CHANGES = {
  worse: { icon: 'down', word: 'Worse' },
  same: { icon: 'same', word: 'Unchanged' },
  better: { icon: 'up', word: 'Better' },
  incomparable: { icon: 'cannot', word: 'Cannot compare' },
  pending: { icon: 'pending', word: 'Not recorded' },
} as const

export function ChangeTag({ item }: { item: Item }) {
  const change = compare(item)
  const { icon, word } = CHANGES[change.kind]
  return <Tag icon={icon}>{word}{'from' in change && (change.from === change.to ? ` at ${change.to}` : `, ${change.from} to ${change.to}`)}</Tag>
}

export const isUrgent = (item: Item) => effectiveUrgency(item) === 'urgent'
export const UrgentTag = ({ item }: { item: Item }) => isUrgent(item) ? <Tag icon="urgent" warn>Urgent</Tag> : null
export const PracticeTag = ({ item }: { item: Item }) =>
  item.moveOut.source === 'practice' && item.moveOut.status !== 'unentered' ? <Tag icon="practice">Practice data</Tag> : null

/** Rooms in the order they first appear in the workbook. */
export function byRoom(items: Item[]): [string, Item[]][] {
  const rooms = new Map<string, Item[]>()
  for (const item of items) rooms.set(item.room, [...rooms.get(item.room) ?? [], item])
  return [...rooms]
}

/** `quiet` is for a standing fact, which should not interrupt a screen reader every time an item opens. */
export function Problem({ quiet, children }: { quiet?: boolean; children: ReactNode }) {
  return <div className="problem" role={quiet ? undefined : 'alert'}><Icon name="warning" /><div>{children}</div></div>
}

/** Runs an async action and keeps its state and error next to the control that started it. */
export function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try { await action() } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  return { busy, error, run }
}

export function ConfirmButton({ label, question, confirm, action }: { label: string; question: string; confirm: string; action: () => Promise<unknown> }) {
  const [asking, setAsking] = useState(false)
  const { busy, error, run } = useAction()
  if (!asking) return <button type="button" className="quiet" onClick={() => setAsking(true)}><Icon name="remove" />{label}</button>
  return (
    <div className="confirm" role="group" aria-label={question}>
      <p>{question}</p>
      <div className="row">
        <button type="button" className="danger" disabled={busy} onClick={() => run(action)}>{confirm}</button>
        <button type="button" autoFocus onClick={() => setAsking(false)}>Keep</button>
      </div>
      {error && <Problem>{error}</Problem>}
    </div>
  )
}

const ACCEPT = 'image/jpeg,image/png,image/webp'
const phaseName = (phase: Phase) => phase === 'moveIn' ? 'move-in' : 'move-out'

export function Photos({ item, phase }: { item: Item; phase: Phase }) {
  const { uploads, picks } = useStore()
  const key = `${item.id}/${phase}`
  const picked = picks.get(key)
  const upload = uploads.get(key)
  const photos = item.photos.filter(p => p.phase === phase)

  function picker(label: string, camera: boolean) {
    return (
      <label className={camera ? 'button camera' : 'button'}>
        <Icon name={camera ? 'camera' : 'image'} />{label}
        <input type="file" className="hidden" accept={ACCEPT} capture={camera ? 'environment' : undefined}
          aria-label={`${label}, ${phaseName(phase)}, ${item.name}`}
          onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (!file) return
            if (camera) void sendPhoto(item.id, phase, { file, source: 'Taken by the inspector', simulated: false })
            else setPick(key, { source: '', simulated: false, ...picked, file })
          }} />
      </label>
    )
  }

  return (
    <div className="photos">
      {photos.map(photo => (
        <figure key={photo.id}>
          <a href={`/api/photos/${photo.id}`} target="_blank" rel="noreferrer">
            <img src={`/api/photos/${photo.id}`} alt={`${item.name}, ${phaseName(phase)}. Open full size`} />
          </a>
          <figcaption>{photo.simulated && <Tag icon="image">Staged or generated</Tag>}{photo.source}</figcaption>
          {!upload && !picked && <div className="row">
            {phase === 'moveOut' && picker('Retake', true)}
            {picker('Replace', false)}
            <ConfirmButton label="Remove" question="Remove this photo?" confirm="Remove photo" action={() => removePhoto(photo.id)} />
          </div>}
        </figure>
      ))}
      {!photos.length && !upload && !picked && <>
        <p className="none">No {phaseName(phase)} photo</p>
        {/* A camera cannot take a move-in photo at move-out, so only an existing file makes sense there. */}
        <div className="row">{phase === 'moveOut' && picker('Take photo', true)}{picker('Choose a file', false)}</div>
      </>}
      {picked && (
        <form className="stack" onSubmit={e => {
          e.preventDefault()
          void sendPhoto(item.id, phase, { ...picked, source: picked.source.trim() || 'Added from a file' })
          setPick(key, null)
        }}>
          <p className="wrap">Add {picked.file.name}</p>
          <label>Where the photo is from (optional)
            <input value={picked.source} onChange={e => setPick(key, { ...picked, source: e.target.value })} />
          </label>
          <label className="tick"><input type="checkbox" checked={picked.simulated} onChange={e => setPick(key, { ...picked, simulated: e.target.checked })} />Staged or generated image</label>
          <div className="row"><button className="primary">Add photo</button><button type="button" onClick={() => setPick(key, null)}>Cancel</button></div>
        </form>
      )}
      {upload && (
        <figure>
          <img src={upload.url} alt={`${item.name}, ${phaseName(phase)}, not saved yet`} />
          {upload.error
            ? <><Problem>Photo not saved. {upload.error}</Problem>
              <div className="row">
                <button type="button" className="primary" onClick={() => sendPhoto(item.id, phase, upload)}><Icon name="retry" />Retry</button>
                <button type="button" onClick={() => dropUpload(key)}>Discard photo</button>
              </div></>
            : <figcaption role="status">Saving photo</figcaption>}
        </figure>
      )}
    </div>
  )
}

export function unfinished(inspection: Inspection) {
  return inspection.items.flatMap(item => {
    const pending = item.moveOut.status === 'unentered'
    const why = pending ? ['Not recorded yet.'] : reviewReasons(item)
    const unsaved = isUnsaved(item.id)
    if (unsaved) why.unshift('Not saved from this device yet.')
    return why.length ? [{ item, unsaved, why: why.join(' '), href: `#/${pending || unsaved ? 'walkthrough' : 'review'}/${item.id}` }] : []
  })
}

export function ReportLinks({ inspection }: { inspection: Inspection }) {
  useStore()
  const [refusal, setRefusal] = useState<string | null>(null)
  const open = unfinished(inspection)
  return (
    <div className="report">
      <div className="row">
        <a className="button" href="/api/report" target="_blank" rel="noreferrer" onClick={async e => {
          setRefusal(null)
          if (!open.length) return
          e.preventDefault()
          const refused = open.some(o => o.unsaved) ? 'Something on this device is not saved yet.' : await reportRefusal()
          if (refused) setRefusal(refused)
          else window.open('/api/report', '_blank', 'noopener')
        }}>Open final report</a>
        <a className="button" href="/api/report?draft=1" target="_blank" rel="noreferrer">Open draft</a>
      </div>
      {refusal && <Problem>
        <p><strong>The final report is not ready.</strong> {open.length ? 'Finish these first:' : refusal}</p>
        {open.length > 0 && <ul className="unfinished">{open.map(({ item, why, href }) =>
          <li key={item.id}><a href={href}>{item.room}: {item.name}</a> {why}</li>)}</ul>}
        <button type="button" onClick={() => setRefusal(null)}>Close</button>
      </Problem>}
    </div>
  )
}

/** Unsaved work counts as done only while its save is on the way. */
export function progress(item: Item): { done: boolean; why: string | null } {
  const slot = drafts.get(item.id)
  if (slot?.state === 'failed') return { done: false, why: 'Not saved' }
  if (slot?.state === 'conflict') return { done: false, why: 'Changed on another device' }
  if (slot?.state === 'incomplete') return { done: false, why: slot.draft.skipped ? 'Needs a reason' : 'Needs a rating' }
  if (hasPick(item.id)) return { done: false, why: 'Photo not added' }
  return { done: slot !== undefined || item.moveOut.status !== 'unentered', why: null }
}
