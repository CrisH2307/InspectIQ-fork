import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Maintenance } from './Maintenance.tsx'
import { Review } from './Review.tsx'
import { Record, Start } from './Start.tsx'
import { cleanUp, isWide, refresh, useStore } from './store.ts'
import { FullPhoto, Icon, plural, Problem } from './ui.tsx'
import { AddItem, Entry, Rooms } from './Walkthrough.tsx'

/** A mistyped address must not break the page. */
const decode = (text: string) => { try { return decodeURIComponent(text) } catch { return '' } }

const onHash = (listener: () => void) => {
  addEventListener('hashchange', listener)
  return () => removeEventListener('hashchange', listener)
}

export function App() {
  const { inspection, loadError, online, photosLeft } = useStore()
  const hash = useSyncExternalStore(onHash, () => location.hash)
  const [view = '', id, room] = hash.replace(/^#\/?/, '').split('/')
  const page = view || (isWide() ? 'review' : 'walkthrough')
  const shown = useRef(hash)

  // A new screen has to be announced and start at its top. The first load keeps the browser's own focus.
  useEffect(() => {
    if (shown.current === hash) return
    shown.current = hash
    if (page !== 'review' || !isWide()) scrollTo(0, 0)
    document.querySelector<HTMLElement>('[data-focus]')?.focus()
  }, [hash, page])

  const leftover = photosLeft !== 0 && <Problem><p>{photosLeft === null ? 'The server could not check whether deleted photos are really gone. Some may still be on its disk.' : `${plural(photosLeft, 'deleted photo')} could not be erased from the server's disk yet. Another program may have the file open.`}</p><button type="button" onClick={cleanUp}>Try again</button></Problem>

  if (!inspection) {
    return (
      <main className="narrow">
        {leftover}
        {loadError && <Problem><p>{loadError}</p><button type="button" onClick={refresh}>Try again</button></Problem>}
        {inspection === null ? <Start /> : !loadError && <p role="status">Loading the inspection</p>}
      </main>
    )
  }

  const item = inspection.items.find(i => i.id === Number(id))
  const link = (to: string, label: string) => <a href={`#/${to}`} aria-current={page === to ? 'page' : undefined}>{label}</a>
  return (
    <>
      <header>
        <a className="unit" href="#/record" aria-current={page === 'record' ? 'page' : undefined}>{inspection.unit}<span>Move-in record</span></a>
        <nav aria-label="Views">{link('walkthrough', 'Walkthrough')}{link('review', 'Review')}{link('maintenance', 'Maintenance')}</nav>
      </header>
      {inspection.fictional && <p className="strip">This apartment and its data are made up.</p>}
      {(!online || loadError) && <p className="strip offline" role="status"><Icon name="warning" />Not connected. What you enter stays on this device until the server is back.</p>}
      {/* The key starts every form afresh when another apartment takes this one's place. */}
      <main key={inspection.id} className={page === 'review' || page === 'photo' ? '' : 'narrow'}>
        {leftover}
        {page === 'record' ? <Record inspection={inspection} />
          : page === 'maintenance' ? <Maintenance inspection={inspection} />
          : page === 'review' ? <Review inspection={inspection} id={Number(id) || null} />
          : page === 'photo' ? <FullPhoto inspection={inspection} id={id ?? ''} />
          : id === 'add' ? <AddItem inspection={inspection} room={decode(room ?? '')} />
          : item ? <Entry key={item.id} inspection={inspection} item={item} />
          : <Rooms inspection={inspection} />}
      </main>
    </>
  )
}
