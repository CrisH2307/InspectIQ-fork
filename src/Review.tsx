import { useEffect, useState } from 'react'
import { canLabel, compare, effectiveUrgency, needsLabel, reviewReasons, summarise, withoutNote } from '../shared/compare.ts'
import { LABELS, URGENCIES, type Decision, type EvidenceRef, type Inspection, type Item, type Phase } from '../shared/types.ts'
import { canSuggest, checkAi, decide, isWide, runAi, setChoice, state, stopAi, useStore } from './store.ts'
import { byRoom, capital, CHANGES, ChangeTag, day, Icon, isUrgent, Photos, plural, PracticeTag, Problem, ratingText, ReportLinks, Tag, time, UrgentTag, useDecisionAction } from './ui.tsx'

const STATUSES = { open: 'To decide', decided: 'Decided', none: 'No decision needed', pending: 'Not recorded' }
function statusOf(item: Item): keyof typeof STATUSES {
  if (reviewReasons(item).length) return 'open'
  if (item.moveOut.status === 'unentered') return 'pending'
  return item.decision ? 'decided' : 'none'
}

const NO_FILTER = { room: '', status: '', change: '', urgent: false }

export function Review({ inspection, id }: { inspection: Inspection; id: number | null }) {
  useStore()
  const [filter, setFilter] = useState({ ...NO_FILTER, status: 'open' })
  const { items } = inspection
  const counts = summarise(items)
  const shown = byRoom(items).flatMap(([, list]) => list).filter(i =>
    (!filter.room || i.room === filter.room) && (!filter.status || statusOf(i) === filter.status)
    && (!filter.change || compare(i).kind === filter.change) && (!filter.urgent || isUrgent(i)))
  const selected = items.find(i => i.id === id)
  const first = shown[0]?.id

  // Pin the first item in the URL, so a save from the phone cannot swap the item being decided.
  useEffect(() => {
    if (!selected && first !== undefined && isWide()) location.replace(`#/review/${first}`)
  }, [selected, first])

  const set = (patch: Partial<typeof filter>) => setFilter({ ...filter, ...patch })
  const open = items.filter(i => statusOf(i) === 'open')
  const next = open.find(i => i !== selected && shown.includes(i)) ?? open.find(i => i !== selected)

  return (
    <div className={selected ? 'review has-item' : 'review'}>
      <div className="overview">
        <div className="top">
          <div>
            <h1 tabIndex={-1} data-focus={selected ? undefined : true}>Review</h1>
            <p role="status">{open.length ? `${plural(open.length, 'item')} ${open.length === 1 ? 'needs' : 'need'} a decision.` : counts.pending ? 'Nothing to decide yet.' : 'Every decision is made.'}{counts.pending > 0 && ` ${counts.pending} not recorded.`}</p>
          </div>
          <ReportLinks inspection={inspection} />
        </div>
        <div className="summary" role="group" aria-label="Filter by change">
          {Object.entries(CHANGES).map(([kind, { icon, word }]) => (
            <button key={kind} type="button" aria-pressed={filter.change === kind}
              onClick={() => set(filter.change === kind ? { change: '' } : { change: kind, status: '' })}>
              <Icon name={icon} />{word}<b>{counts[kind as keyof typeof counts]}</b>
            </button>
          ))}
        </div>
        <div className="rooms" role="group" aria-label="Filter by room">
          <button type="button" aria-pressed={!filter.room} onClick={() => set({ room: '' })}>All rooms</button>
          {byRoom(items).map(([room, list]) => {
            const left = list.filter(i => statusOf(i) === 'open').length
            return <button key={room} type="button" aria-pressed={filter.room === room} onClick={() => set({ room })}>{room}<small>{left ? `${left} to decide` : 'none open'}</small></button>
          })}
        </div>
        <Suggestions items={items} />
      </div>

      <div className="queue">
        <div className="filters">
          <label>Status
            <select value={filter.status} onChange={e => set({ status: e.target.value })}>
              <option value="">All</option>
              {Object.entries(STATUSES).map(([value, word]) => <option key={value} value={value}>{word}</option>)}
            </select>
          </label>
          <label className="tick"><input type="checkbox" checked={filter.urgent} onChange={e => set({ urgent: e.target.checked })} />Urgent only</label>
        </div>
        <p className="count" role="status">{plural(shown.length, 'item')} shown</p>
        {!shown.length && <p>No item matches. <button type="button" onClick={() => setFilter(NO_FILTER)}>Show all items</button></p>}
        <ul className="panel list">{shown.map(item => {
          const status = statusOf(item)
          return (
            <li key={item.id}>
              <a className="line" href={`#/review/${item.id}`} aria-current={item === selected ? 'true' : undefined}>
                <span><strong>{item.name}</strong><small>{item.room}</small><ChangeTag item={item} /><PracticeTag item={item} /></span>
                <span className="value"><UrgentTag item={item} />
                  <Tag icon={status === 'open' ? 'warning' : status === 'pending' ? 'pending' : 'check'}>{status === 'decided' ? capital(item.decision?.label ?? 'no label') : STATUSES[status]}</Tag>
                </span>
              </a>
            </li>
          )
        })}</ul>
      </div>

      {selected
        ? <Detail key={selected.id} inspection={inspection} item={selected} next={next} />
        : <p className="empty">Choose an item to compare the two dates.</p>}
    </div>
  )
}

function Suggestions({ items }: { items: Item[] }) {
  const { ai, run } = useStore()
  useEffect(() => { void checkAi() }, [])
  const waiting = items.filter(canSuggest)
  const current = items.find(i => i.id === run?.id)
  if (run?.kind === 'suggest' && run.total > 1) return (
    <div className="ai-bar">
      <p role="status">Suggesting labels, {run.done + 1} of {run.total}{current && `: ${current.name}, ${current.room}`}</p>
      <progress value={run.done} max={run.total} aria-label="Labels suggested" />
      <button type="button" disabled={run.stopping} onClick={stopAi}>{run.stopping ? 'Stopping after this one' : 'Stop'}</button>
    </div>
  )
  if (ai && !ai.ready) return (
    <Problem>
      <p><strong>AI suggestions are not available.</strong> {ai.problem} You can still choose every label yourself.</p>
      <button type="button" onClick={checkAi}><Icon name="retry" />Check again</button>
    </Problem>
  )
  if (!waiting.length) return null
  return (
    <div className="ai-bar">
      <p>{plural(waiting.length, 'item')} got worse and {waiting.length === 1 ? 'has' : 'have'} no suggested label yet.</p>
      <button type="button" disabled={!ai || !!run} onClick={() => runAi('suggest', waiting.map(i => i.id))}><Icon name="ai" />{waiting.length === 1 ? 'Suggest a label' : `Suggest labels for all ${waiting.length}`}</button>
    </div>
  )
}

function Detail({ inspection, item, next }: { inspection: Inspection; item: Item; next: Item | undefined }) {
  const { choices } = useStore()
  const change = compare(item)
  const reasons = reviewReasons(item)
  return (
    <article className="detail">
      <div className="heading">
        <a className="back only-narrow" href="#/review"><Icon name="back" />All items</a>
        <h2 tabIndex={-1} data-focus>{item.name}</h2>
        <p>{item.room} <ChangeTag item={item} /> <UrgentTag item={item} /> <PracticeTag item={item} /></p>
        {change.kind === 'incomparable' && <p>{change.why}.</p>}
        {item.decision && <p className="hint">Adding, replacing or removing a photo removes the final label.</p>}
      </div>
      <div className="evidence">
        <Side inspection={inspection} item={item} phase="moveIn" />
        <Side inspection={inspection} item={item} phase="moveOut" />
        <PhotoComparison item={item} />
      </div>
      <div className="verdict">
        {needsLabel(item) && <AiSuggestion inspection={inspection} item={item} />}
        {needsLabel(item) || reasons.length || item.decision || choices.has(item.id)
          ? <Decide inspection={inspection} item={item} reasons={reasons} />
          : <section className="panel"><h3>{change.kind === 'pending' ? 'Not recorded yet' : 'No decision needed'}</h3>
            {change.kind === 'pending'
              ? <a href={`#/walkthrough/${item.id}`}>Record it in the walkthrough</a>
              : <p>Nothing on this item was flagged.</p>}
          </section>}
        {next && <a className="button" href={`#/review/${next.id}`}>Next to decide: {next.name}, {next.room}<Icon name="next" /></a>}
      </div>
    </article>
  )
}

function Side({ inspection, item, phase }: { inspection: Inspection; item: Item; phase: Phase }) {
  const { moveIn, moveOut } = item
  const before = phase === 'moveIn'
  const record = before ? moveIn : moveOut
  return (
    <section className="panel side">
      <h3>{before ? 'Move-in' : 'Move-out'}<small>{day(before ? inspection.moveInDate : inspection.moveOutDate)}</small></h3>
      <p className="rating">{!before && moveOut.status === 'unentered' ? 'Not recorded' : !before && moveOut.status === 'skipped' ? 'Could not inspect' : ratingText(record.rating)}{before && <small> Age: {moveIn.age ?? 'not given'}</small>}</p>
      {!before && moveOut.skipReason && <p>Reason: {moveOut.skipReason}</p>}
      <p className="note">{record.note ?? 'No note'}</p>
      <Photos item={item} phase={phase} />
    </section>
  )
}

const OUTCOMES = { 'difference': 'Possible change spotted.', 'no difference': 'No change spotted.', 'cannot compare': 'The AI could not match these photos. Compare them yourself.' }

function PhotoComparison({ item }: { item: Item }) {
  const { run, ai, aiErrors } = useStore()
  const { photoCheck: check, photos } = item
  if (!check && !(photos.some(p => p.phase === 'moveIn') && photos.some(p => p.phase === 'moveOut'))) return null
  const running = run?.kind === 'photo-check' && run.id === item.id
  const error = aiErrors.get(`photo-check/${item.id}`)
  return (
    <section className="ai-box compare">
      <h3><Icon name="ai" />Possible changes in the photos</h3>
      <p className="hint">AI can miss changes or report ones that are not there, most often when the photos are taken from different spots. Compare them yourself.</p>
      {check && <>
        <p><strong>{OUTCOMES[check.outcome]}</strong></p>
        {check.observations.length > 0 && <ul>{check.observations.map((o, i) => <li key={i}>{o}</li>)}</ul>}
        {check.uncertainty && <p>Not certain: {check.uncertainty}</p>}
        {check.conflict && <Problem quiet><strong>Please look.</strong> {check.conflict}</Problem>}
        <p className="hint">{check.model}, {time(check.createdAt)}</p>
      </>}
      {error && <Problem>The photos were not compared. {error}</Problem>}
      <button type="button" disabled={!!run || !ai?.ready} onClick={() => runAi('photo-check', [item.id])}><Icon name={check ? 'retry' : 'ai'} />{running ? 'Comparing photos' : check ? 'Compare again' : 'Compare photos'}</button>
      {running && <p role="status">Comparing the two photos. This can take a minute.</p>}
    </section>
  )
}

function evidenceText(ref: EvidenceRef, item: Item, { moveInDate, moveOutDate }: Inspection) {
  switch (ref) {
    case 'moveIn.age': return `Age at move-in: ${item.moveIn.age ?? 'not given'}`
    case 'moveIn.rating': return `Move-in rating: ${ratingText(item.moveIn.rating)}`
    case 'moveIn.note': return `Move-in note: ${item.moveIn.note ?? 'none'}`
    case 'moveOut.rating': return `Move-out rating: ${ratingText(item.moveOut.rating)}`
    case 'moveOut.note': return `Move-out note: ${item.moveOut.note ?? 'none'}`
    case 'tenancy': return `Tenancy: ${day(moveInDate)} to ${day(moveOutDate)}`
  }
}

/** The urgency that applies before the manager says anything. Unsafe outranks the AI. */
const startingUrgency = (item: Item) => effectiveUrgency({ ...item, decision: null })

function AiSuggestion({ inspection, item }: { inspection: Inspection; item: Item }) {
  const { run, ai, aiErrors } = useStore()
  const { busy, error, run: act } = useDecisionAction(item)
  const hasNote = !!item.moveOut.note?.trim()
  // Also covers suggestions saved before the app wrote these sentences itself.
  const suggestion = item.suggestion && { ...item.suggestion, ...(hasNote ? {} : withoutNote(item)) }
  const running = run?.kind === 'suggest' && run.id === item.id
  const failure = aiErrors.get(`suggest/${item.id}`) ?? item.aiFailure?.error
  const urgency = startingUrgency(item)
  return (
    <section className="ai-box">
      <h3><Icon name="ai" />AI suggestion, not final</h3>
      {suggestion ? <>
        <p className="big">{capital(suggestion.label)}</p>
        <p>{suggestion.reason}</p>
        <p className="hint">{hasNote ? "These are the AI's own words. Check them against the record below." : 'There is no move-out note, so the AI guessed the label and urgency from the rest of the record. The app wrote these sentences.'}</p>
        <p><strong>{capital(suggestion.urgency)}.</strong> {suggestion.urgencyReason}</p>
        {urgency !== suggestion.urgency && <p>It was rated unsafe, so it counts as urgent.</p>}
        <h4>Based on</h4>
        <ul>{suggestion.evidence.map(ref => <li key={ref}>{evidenceText(ref, item, inspection)}</li>)}</ul>
        <p>{suggestion.uncertainty ? `Not certain: ${suggestion.uncertainty}` : 'The AI reported no uncertainty.'}</p>
        <p className="hint">{suggestion.model}, {time(suggestion.createdAt)}</p>
        {!item.decision?.label && <button type="button" className="primary" disabled={busy}
          onClick={() => act(() => decide(inspection, item, { label: suggestion.label, urgency, reason: state.choices.get(item.id)?.reason?.trim() || null }))}>
          <Icon name="check" />Accept {suggestion.label}, {urgency}</button>}
        {error && <Problem>Not saved. {error}</Problem>}
      </> : !failure && <p>No suggestion yet.</p>}
      {failure && !running && <Problem>The AI gave no usable label. {failure} Choose a label below, or try again.</Problem>}
      <button type="button" disabled={!!run || !ai?.ready} onClick={() => runAi('suggest', [item.id])}>
        <Icon name={suggestion || failure ? 'retry' : 'ai'} />{suggestion || failure ? 'Ask again' : 'Suggest a label'}</button>
      {running && <p role="status">Asking the AI about this item.</p>}
    </section>
  )
}

function Decide({ inspection, item, reasons }: { inspection: Inspection; item: Item; reasons: string[] }) {
  const started = useStore().choices.get(item.id)
  const choice = started ?? {}
  const choose = (next: typeof choice) => setChoice(inspection, item.id, { ...next, sent: undefined })
  const { busy, error, run } = useDecisionAction(item)
  const { decision, suggestion } = item
  const declined = needsLabel(item)
  // A label chosen before the record changed may no longer be on offer.
  const isOffered = choice.label === null ? !declined : canLabel(item)
  const label = choice.label !== undefined && isOffered ? choice.label : decision ? decision.label : undefined
  const urgency = choice.urgency ?? decision?.urgency ?? startingUrgency(item)
  const reason = choice.reason ?? decision?.reason ?? ''
  const ready = declined ? !!label : label !== undefined
  const final = decision && !(declined && !decision.label) ? decision : null
  return (
    <section className={final && !reasons.length ? 'panel final' : 'panel'}>
      <h3>{final ? <><Icon name="check" />Final label</> : 'Your decision'}</h3>
      {final && <FinalLabel decision={final} />}
      {reasons.length > 0 && <Problem quiet>{reasons.map(r => <p key={r}>{r}</p>)}</Problem>}
      <form className="stack" onSubmit={e => {
        e.preventDefault()
        if (!ready) return
        void run(() => decide(inspection, item, { label: label ?? null, urgency, reason: reason.trim() || null }))
      }}>
        <fieldset><legend>Label</legend>
          {canLabel(item) && LABELS.map(l => <Option key={l} name="label" text={capital(l)} checked={label === l} onChoose={() => choose({ ...choice, label: l })} />)}
          {!declined && <Option name="label" text="No label needed" checked={label === null} onChoose={() => choose({ ...choice, label: null })} />}
        </fieldset>
        <fieldset><legend>Urgency</legend>
          {URGENCIES.map(u => <Option key={u} name="urgency" text={capital(u)} checked={urgency === u} onChoose={() => choose({ ...choice, urgency: u })} />)}
        </fieldset>
        {!choice.urgency && !decision?.urgency && urgency && <p className="hint">{item.moveOut.rating === 1 ? 'Urgent because it was rated unsafe.' : 'Urgency filled in from the AI suggestion.'}</p>}
        <label>Reason (optional)
          <textarea rows={2} maxLength={2000} value={reason} onChange={e => choose({ ...choice, reason: e.target.value })} />
        </label>
        {suggestion && label && label !== suggestion.label && <p className="hint">This differs from the AI, which suggested {suggestion.label}.</p>}
        {error && <Problem>Not saved. {error} Your choices are kept.</Problem>}
        <button className={suggestion && !final ? '' : 'primary'} disabled={busy || !ready}>{final ? 'Update final label' : 'Confirm final label'}</button>
        {started && <button type="button" disabled={busy} onClick={() => setChoice(inspection, item.id, null)}>Undo changes</button>}
        {started && final && <p className="hint">Your change is not confirmed yet. The report still has the final label above.</p>}
        {!ready && <p className="hint">Choose a label to confirm.</p>}
      </form>
    </section>
  )
}

function FinalLabel({ decision }: { decision: Decision }) {
  const { label, urgency, suggestion, reason, decidedAt } = decision
  return (
    <div role="status">
      <p className="big">{capital(label ?? 'no label needed')}{urgency && `, ${urgency}`}</p>
      <p className="hint">Confirmed by the manager on {time(decidedAt)}{suggestion && (suggestion.label === label ? ', same as the AI suggestion' : `, changed from the AI suggestion of ${suggestion.label}`)}</p>
      {reason && <p>{reason}</p>}
    </div>
  )
}

function Option({ name, text, checked, onChoose }: { name: string; text: string; checked: boolean; onChoose: () => void }) {
  return <label className="option"><input type="radio" name={name} checked={checked} onChange={onChoose} />{text}</label>
}
