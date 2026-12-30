import { effectiveUrgency } from '../shared/compare.ts'
import { URGENCIES, type Inspection, type Item } from '../shared/types.ts'
import { capital, Icon, isUrgent, plural, PracticeTag, ratingText, Tag, UrgentTag } from './ui.tsx'

const rank = (item: Item) => {
  const urgency = effectiveUrgency(item)
  return urgency ? URGENCIES.indexOf(urgency) : URGENCIES.length
}

function urgencySource({ decision, moveOut }: Item) {
  if (decision?.urgency) return 'Set by the manager'
  return moveOut.rating === 1 ? 'Because it was rated unsafe' : 'Suggested by AI, not confirmed'
}

export function Maintenance({ inspection }: { inspection: Inspection }) {
  const items = inspection.items
    .filter(i => i.decision?.label === 'maintenance' || isUrgent(i))
    .sort((a, b) => rank(a) - rank(b))
  return (
    <>
      <h1 tabIndex={-1} data-focus>Maintenance</h1>
      <p>{items.length ? `${plural(items.length, 'item')}, most urgent first.` : 'Nothing here yet.'} Items appear once you label them maintenance, or when they are urgent.</p>
      {items.map(item => {
        const urgency = effectiveUrgency(item)
        const { moveOut, decision } = item
        return (
          <article key={item.id} className="panel job">
            <div>
              <h2>{item.name}</h2>
              <p>{item.room} <PracticeTag item={item} /></p>
              <p>{ratingText(moveOut.rating)} at move-out. {moveOut.note ?? moveOut.skipReason ?? 'No note.'}</p>
              <a href={`#/review/${item.id}`}>Open in review<Icon name="next" /></a>
            </div>
            <dl>
              <div><dt>Urgency</dt><dd><UrgentTag item={item} />{urgency !== 'urgent' && capital(urgency ?? 'not set')}{urgency && <small>{urgencySource(item)}</small>}</dd></div>
              <div><dt>Label</dt><dd>{decision
                ? <Tag icon="check">{capital(decision.label ?? 'no label needed')}</Tag>
                : <Tag icon="pending">Not decided</Tag>}</dd></div>
            </dl>
            {item.photos.filter(p => p.phase === 'moveOut').map(p =>
              <a key={p.id} href={`/api/photos/${p.id}`} target="_blank" rel="noreferrer">
                <img src={`/api/photos/${p.id}`} alt={`${item.name} at move-out. Open full size`} />
                {p.simulated && <small>Staged or generated</small>}
              </a>)}
          </article>
        )
      })}
    </>
  )
}
