import { useCallback, useEffect, useState } from 'react'
import RecordList from './RecordList.jsx'
import RecordDetail from './RecordDetail.jsx'
import Login from './Login.jsx'
import { startSync, subscribe } from './offline/sync.js'

export default function App() {
  const [selectedId, setSelectedId] = useState(null)
  // undefined = zjišťuje se, null = nepřihlášen (a auth je vyžadována)
  const [me, setMe] = useState(undefined)
  const [sync, setSync] = useState({ online: true, pending: 0, flushing: false })

  const checkAuth = useCallback(() => {
    fetch('/api/me')
      .then((r) => r.json())
      .then((data) => {
        if (!data.auth_required) setMe({ auth: false })
        else setMe(data.user ? { auth: true, ...data.user } : null)
      })
      .catch(() => setMe({ auth: false }))
  }, [])

  useEffect(() => {
    checkAuth()
    // API vrátilo 401 (vypršelá session) → zpět na přihlášení
    const onAuthRequired = () => setMe(null)
    window.addEventListener('auth-required', onAuthRequired)
    return () => window.removeEventListener('auth-required', onAuthRequired)
  }, [checkAuth])

  // offline fronta korektur: spustit synchronizaci a sledovat její stav
  useEffect(() => {
    startSync()
    return subscribe(setSync)
  }, [])

  if (me === undefined) return null
  if (me === null) return <Login />

  const user = me.auth ? me : null

  return (
    <div className="app">
      <OfflineBar sync={sync} />
      {selectedId === null ? (
        <RecordList onOpen={setSelectedId} user={user} />
      ) : (
        <RecordDetail id={selectedId} onBack={() => setSelectedId(null)} />
      )}
    </div>
  )
}

function zmeny(n) {
  if (n === 1) return '1 změna'
  if (n >= 2 && n <= 4) return `${n} změny`
  return `${n} změn`
}

function OfflineBar({ sync }) {
  if (sync.online && sync.pending === 0) return null
  let text
  if (!sync.online) {
    text =
      sync.pending > 0
        ? `Offline — čeká na uložení: ${zmeny(sync.pending)}`
        : 'Offline — pracuje se z uložené kopie'
  } else {
    text = sync.flushing
      ? 'Ukládám změny…'
      : `Čeká na uložení: ${zmeny(sync.pending)}`
  }
  return (
    <div className={`offline-bar ${sync.online ? 'syncing' : 'offline'}`}>
      {text}
    </div>
  )
}
