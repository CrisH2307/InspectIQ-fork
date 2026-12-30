import { useEffect, useState } from 'react'
import { compare } from '../shared/compare.ts'
import type { Inspection, Item, Rating } from '../shared/types.ts'
import { draftFrom, missing } from './drafts.ts'
import { addItem, forgetNewItemError, drafts, fillPractice, failedUpload, hasPick, newItemKey, uploadOf, useStore, useSticky } from './store.ts'
import { byRoom, day, Icon, Photos, plural, PracticeTag, Problem, progress, RATINGS, ratingText, ratingWord, Tag, useAction } from './ui.tsx'

/** The next item still open after this one, going round to the start. */
function nextOpen(items: Item[], after?: Item) {
  const from = after ? items.indexOf(after) + 1 : 0
  return [...items.slice(from), ...items.slice(0, from)].find(i => i !== after && !progress(i).done)
}

export function Rooms({ inspection }: { inspection: Inspection }) {
  useStore()
  const rooms = byRoom(inspection.items)
  const ordered = rooms.flatMap(([, items]) => items)
  const done = ordered.filter(i => progress(i).done).length
  const next = nextOpen(ordered)
  return (
    <>
      <h1 tabIndex={-1} data-focus>Walkthrough</h1>
      <p>{done} of {ordered.length} recorded for the move-out on {day(inspection.moveOutDate)}.</p>
      <progress value={done} max={ordered.length} aria-label="Items recorded" />
      {rooms.map(([room, items]) => (
        <details key={room} className="panel list" open={room === next?.room}>
          <summary><h2>{room}</h2><span className="count">{items.filter(i => progress(i).done).length} of {items.length}</span></summary>
          <ul>{items.map(item => <Row key={item.id} item={item} />)}</ul>
          <a className="line add" href={`#/walkthrough/add/${encodeURIComponent(room)}`}><span><Icon name="add" />Add an item to {room}</span></a>
        </details>
      ))}
      <div className="row"><a className="button" href="#/walkthrough/add"><Icon name="add" />Add an item to a new room</a></div>
      {ordered.some(i => i.moveOut.status === 'unentered') && <Practice rooms={rooms} />}
      <div className="bar">
        {next
          ? <a className="button primary" href={`#/walkthrough/${next.id}`}>{done ? 'Next' : 'Start'}: {next.name}, {next.room}<Icon name="next" /></a>
          : <a className="button primary" href="#/review">All recorded. Go to review<Icon name="next" /></a>}
      </div>
    </>
  )
}

function Row({ item }: { item: Item }) {
  const { done, why } = progress(item)
  const { status, rating } = item.moveOut
  return (
    <li>
      <a className="line" href={`#/walkthrough/${item.id}`}>
        <span><strong>{item.name}</strong><PracticeTag item={item} /></span>
        <span className="value">
          {why ? <Tag icon="warning" warn>{why}</Tag>
            : !done ? <Tag icon="pending">Not recorded</Tag>
            : status === 'unentered' ? <Tag icon="pending">Saving</Tag>
            : <Tag icon={status === 'skipped' ? 'cannot' : 'check'}>{status === 'skipped' ? 'Could not inspect' : ratingText(rating)}</Tag>}
        </span>
      </a>
    </li>
  )
}

function Practice({ rooms }: { rooms: [string, Item[]][] }) {
  const { busy, error, run } = useAction()
  const [chosen, setChosen] = useState<Record<string, boolean>>({})
  // Rooms already started by hand stay out unless the manager says otherwise.
  const mine = (room: string, items: Item[]) =>
    chosen[room] ?? items.some(i => drafts.get(i.id) || (i.moveOut.status !== 'unentered' && i.moveOut.source === 'manual'))
  const except = rooms.filter(([room, items]) => mine(room, items)).map(([room]) => room)
  const others = rooms.length - except.length
  return (
    <section className="practice">
      <h2><Icon name="practice" />Practice only</h2>
      <p>Tick the rooms you will record yourself. The rest get the sample workbook's move-out results and stay labelled as practice data.</p>
      <div className="ticks">{rooms.map(([room, items]) => (
        <label key={room} className="tick"><input type="checkbox" checked={mine(room, items)} onChange={e => setChosen({ ...chosen, [room]: e.target.checked })} />{room}</label>
      ))}</div>
      <button type="button" disabled={busy || !others} onClick={() => run(() => fillPractice(except))}>
        {except.length ? 'Fill the other rooms with sample data' : 'Fill every room with sample data'}
      </button>
      {error && <Problem>{error}</Problem>}
    </section>
  )
}

export function Entry({ inspection, item }: { inspection: Inspection; item: Item }) {
  useStore()
  const { id, moveIn, moveOut } = item
  const slot = drafts.get(id)
  const draft = slot?.draft ?? draftFrom(moveOut)
  const needed = missing(draft)
  const rooms = byRoom(inspection.items)
  const room = rooms.find(([name]) => name === item.room)![1]
  const next = nextOpen(rooms.flatMap(([, items]) => items), item)
  const change = compare({ moveIn, moveOut: { ...moveOut, status: 'inspected', rating: draft.rating } })
  // Leaving the screen does not fire blur, and the store has to know that typing stopped.
  useEffect(() => () => drafts.focus(null), [])
  const typing = { onFocus: () => drafts.focus(id), onBlur: () => drafts.focus(null) }
  const rate = (rating: Rating) => drafts.edit(id, { rating, skipped: false }, true)

  return (
    <>
      <a className="back" href="#/walkthrough"><Icon name="back" />All rooms</a>
      <h1 tabIndex={-1} data-focus>{item.name}</h1>
      <p>{item.room}, item {room.indexOf(item) + 1} of {room.length} <PracticeTag item={item} /></p>

      {item.decision && <p className="hint"><strong>The manager already decided: {item.decision.label ?? 'no label needed'}.</strong> A change to this record or its photos removes that decision.</p>}
      <section className="panel before">
        <h2>Move-in, {day(inspection.moveInDate)}</h2>
        <dl>
          <div><dt>Rating</dt><dd>{ratingText(moveIn.rating)}</dd></div>
          <div><dt>Age</dt><dd>{moveIn.age ?? 'Not given'}</dd></div>
          <div className="wide"><dt>Note</dt><dd>{moveIn.note ?? 'None'}</dd></div>
        </dl>
        <Photos item={item} phase="moveIn" />
      </section>

      <section className="stack">
        <h2>Move-out, {day(inspection.moveOutDate)}</h2>
        <div role="group" aria-label="Move-out rating" className="ratings">
          {RATINGS.map(r => (
            <button key={r} type="button" aria-pressed={!draft.skipped && draft.rating === r} className={r === 1 ? 'unsafe' : ''} onClick={() => rate(r)}>
              <b>{r}</b>{ratingWord(r)}
            </button>
          ))}
        </div>
        {!draft.skipped && draft.rating !== null && change.kind !== 'pending' && <p className="hint">
          {change.kind === 'incomparable' ? `${change.why}. The two dates cannot be compared.`
            : change.kind === 'same' ? 'Same rating as move-in.'
            : `${change.kind === 'worse' ? 'Down' : 'Up'} from ${change.from} at move-in.`}
        </p>}
        <button type="button" className="skip" aria-pressed={draft.skipped} onClick={() => drafts.edit(id, { skipped: !draft.skipped }, true)}>
          <Icon name="cannot" />Could not inspect
        </button>
        {draft.skipped && <label>Why it could not be inspected (required)
          <input value={draft.skipReason} required maxLength={500} {...typing} onChange={e => drafts.edit(id, { skipReason: e.target.value })} />
        </label>}
        <label>Note
          <textarea rows={3} maxLength={2000} value={draft.note} {...typing} onChange={e => drafts.edit(id, { note: e.target.value })} />
        </label>
        <h3>Move-out photo</h3>
        <Photos item={item} phase="moveOut" />
      </section>

      {slot?.state === 'conflict' && <Problem>
        {item.decision && item.decision.decidedAt !== slot.seen && <p>The manager decided on this item in the meantime: {item.decision.label ?? 'no label needed'}. Saving yours removes that decision.</p>}
        <p>{slot.base === moveOut.updatedAt ? 'The saved record' : 'The saved record changed after you started. It now'} says {moveOut.status === 'skipped' ? `could not inspect, ${moveOut.skipReason}` : ratingText(moveOut.rating)}{moveOut.note && `, "${moveOut.note}"`}.</p>
        <div className="row">
          <button type="button" onClick={() => drafts.keepMine(id)}>Save mine instead</button>
          <button type="button" onClick={() => drafts.useTheirs(id)}>Use the other version</button>
        </div>
      </Problem>}

      <div className="bar">
        <div role="status" className="save">
          {slot?.state === 'failed' ? <Tag icon="warning" warn>Not saved</Tag>
            : slot?.state === 'conflict' ? <Tag icon="warning" warn>Not saved. Choose a version above</Tag>
            : needed ? <Tag icon="pending">Not complete. {needed}</Tag>
            : slot && slot.state !== 'saved' ? <Tag icon="pending">Saving</Tag>
            : hasPick(id) ? <Tag icon="warning" warn>Photo not added yet</Tag>
            : failedUpload(id) ? <Tag icon="warning" warn>Photo not saved</Tag>
            : uploadOf(id) ? <Tag icon="pending">Saving photo</Tag>
            : <Tag icon="check">Saved</Tag>}
          {slot?.state === 'failed' && <>
            <button type="button" onClick={() => drafts.retry(id)}><Icon name="retry" />Retry</button>
            <small>{slot.error} Your entry is kept on this device.</small>
          </>}
          {needed && slot && moveOut.status !== 'unentered' && <small>The last saved record stays until then.</small>}
        </div>
        {next
          ? <a className="button primary" href={`#/walkthrough/${next.id}`}>Next: {next.name}{next.room !== item.room && `, ${next.room}`}<Icon name="next" /></a>
          : <a className="button primary" href={progress(item).done ? '#/review' : '#/walkthrough'}>{progress(item).done ? 'All recorded. Go to review' : 'Back to all rooms'}<Icon name="next" /></a>}
      </div>
    </>
  )
}

const EMPTY = { room: '', name: '', age: '', rating: '', note: '' }

export function AddItem({ inspection, room }: { inspection: Inspection; room: string }) {
  const [form, setForm] = useSticky(newItemKey(inspection), EMPTY)
  const { busy, error } = useStore().adding
  const value = { ...form, room: form.room || room }
  const set = (patch: Partial<typeof EMPTY>) => setForm({ ...value, ...patch })
  return (
    <>
      <a className="back" href="#/walkthrough"><Icon name="back" />All rooms</a>
      <h1 tabIndex={-1} data-focus>Add an item</h1>
      <form className="stack" onSubmit={e => {
        e.preventDefault()
        void addItem({
          room: value.room.trim(), name: value.name.trim(), age: value.age.trim() || null,
          rating: value.rating ? Number(value.rating) as Rating : null, note: value.note.trim() || null,
        }).then(item => {
          if (!item) return
          setForm(null)
          // The manager may have gone to another screen meanwhile.
          if (location.hash.startsWith('#/walkthrough/add')) location.hash = `#/walkthrough/${item.id}`
        })
      }}>
        {/* What is typed after sending would be lost. */}
        <fieldset className="stack" disabled={busy}>
        <label>Room
          <input required list="rooms" value={value.room} onChange={e => set({ room: e.target.value })} />
          <datalist id="rooms">{byRoom(inspection.items).map(([name]) => <option key={name} value={name} />)}</datalist>
        </label>
        <label>What to check<input required value={value.name} onChange={e => set({ name: e.target.value })} /></label>
        <label>Age at move-in (optional)<input value={value.age} onChange={e => set({ age: e.target.value })} /></label>
        <label>Rating at move-in
          <select value={value.rating} onChange={e => set({ rating: e.target.value })}>
            <option value="">No rating, cannot be compared</option>
            {RATINGS.map(r => <option key={r} value={r}>{ratingText(r)}</option>)}
          </select>
        </label>
        <label>Note at move-in (optional)<textarea rows={2} value={value.note} onChange={e => set({ note: e.target.value })} /></label>
        </fieldset>
        {error && <Problem>{error}</Problem>}
        <div className="row"><button className="primary" disabled={busy}>Add item</button>{!busy && <a className="button" href="#/walkthrough" onClick={() => { setForm(null); forgetNewItemError() }}>Cancel</a>}</div>
      </form>
      <p className="hint">{plural(inspection.items.length, 'item')} so far. The move-out rating comes next.</p>
    </>
  )
}
