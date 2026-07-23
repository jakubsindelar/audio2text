import { useCallback, useEffect, useState } from 'react'
import RecordList from './RecordList.jsx'
import RecordDetail from './RecordDetail.jsx'
import Login from './Login.jsx'

export default function App() {
  const [selectedId, setSelectedId] = useState(null)
  // undefined = zjišťuje se, null = nepřihlášen (a auth je vyžadována)
  const [me, setMe] = useState(undefined)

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

  if (me === undefined) return null
  if (me === null) return <Login />

  const user = me.auth ? me : null

  return (
    <div className="app">
      {selectedId === null ? (
        <RecordList onOpen={setSelectedId} user={user} />
      ) : (
        <RecordDetail id={selectedId} onBack={() => setSelectedId(null)} />
      )}
    </div>
  )
}
