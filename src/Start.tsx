import { useState } from 'react'
import type { Inspection } from '../shared/types.ts'
import { ApiError, importSample, importWorkbook, reset } from './store.ts'
import { byRoom, ConfirmButton, day, plural, Problem, ratingText, ReportLinks, useAction } from './ui.tsx'

const FIELDS = [['unit', 'Unit', 'text'], ['moveInDate', 'Move-in date', 'date'], ['moveOutDate', 'Move-out date', 'date']] as const

export function Start() {
  const [file, setFile] = useState<File | null>(null)
  const [missing, setMissing] = useState<string[]>([])
  const [given, setGiven] = useState<Record<string, string>>({})
  const { busy, error, run } = useAction()

  const open = (action: () => Promise<void>) => run(async () => {
    try {
      await action()
      location.hash = '#/record'
    } catch (e) {
      if (e instanceof ApiError) setMissing(e.missing)
      throw e
    }
  })

  return (
    <>
      <h1 tabIndex={-1} data-focus>Load the move-in record</h1>
      <p>Choose the workbook from the move-in inspection. You then record the move-out room by room and review what changed.</p>
      <form className="stack panel" onSubmit={e => { e.preventDefault(); if (file) void open(() => importWorkbook(file, given)) }}>
        <fieldset className="stack" disabled={busy}>
        <label>Workbook (.xlsx)
          <input type="file" required accept=".xlsx" onChange={e => { setFile(e.target.files?.[0] ?? null); setMissing([]); setGiven({}) }} />
        </label>
        {file && FIELDS.map(([name, label, type]) =>
          <label key={name}>{label}
            <input type={type} required aria-invalid={missing.includes(name)} value={given[name] ?? ''} onChange={e => setGiven({ ...given, [name]: e.target.value })} />
          </label>)}
        {file && <label>Is this a real apartment?
          <select required aria-invalid={missing.includes('fictional')} value={given.fictional ?? ''} onChange={e => setGiven({ ...given, fictional: e.target.value })}>
            <option value="" disabled>Choose</option>
            <option value="false">Yes, it is real</option>
            <option value="true">No, it is made up</option>
          </select>
        </label>}
        </fieldset>
        {error && <Problem>{error}</Problem>}
        <div className="row">
          <button className="primary" disabled={busy || !file}>Load workbook</button>
          <button type="button" disabled={busy} onClick={() => open(importSample)}>Use the sample apartment</button>
        </div>
        {busy && <p role="status">Loading the workbook</p>}
      </form>
    </>
  )
}

export function Record({ inspection }: { inspection: Inspection }) {
  const { items } = inspection
  const rooms = byRoom(items)
  const unrated = items.filter(i => i.moveIn.rating === null).length
  return (
    <>
      <h1 tabIndex={-1} data-focus>{inspection.unit}</h1>
      <p>Moved in {day(inspection.moveInDate)}. Moved out {day(inspection.moveOutDate)}.</p>
      <p>{plural(items.length, 'item')} in {plural(rooms.length, 'room')}. {unrated === 0 ? 'Every item has a move-in rating.' : `${plural(unrated, 'item')} without a move-in rating cannot be compared.`}</p>
      <div className="row"><a className="button primary" href="#/walkthrough">Go to the walkthrough</a></div>
      <ReportLinks inspection={inspection} />
      <h2>Move-in record</h2>
      {rooms.map(([room, list]) => (
        <section key={room} className="panel list">
          <h3>{room} <span className="count">{plural(list.length, 'item')}</span></h3>
          <ul>{list.map(({ id, name, moveIn }) => (
            <li key={id} className="line">
              <span><strong>{name}</strong><small>{[moveIn.age, moveIn.note].filter(Boolean).join('. ') || 'No age or note'}</small></span>
              <span className="value">{ratingText(moveIn.rating)}</span>
            </li>))}
          </ul>
        </section>
      ))}
      <h2>Start over</h2>
      <p>Removes this inspection, its photos and every decision from the server.</p>
      <ConfirmButton label="Remove this inspection" question="Remove everything recorded for this apartment? This cannot be undone." confirm="Remove inspection" action={reset} />
    </>
  )
}
