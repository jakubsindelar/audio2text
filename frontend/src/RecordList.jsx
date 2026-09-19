import { useEffect, useRef, useState } from 'react'
import { api } from './api.js'
import { StavBadge } from './StavBadge.jsx'
import { formatEta, formatDuration } from './Progress.jsx'

export default function RecordList({ onOpen, user }) {
  const [records, setRecords] = useState([])
  const [error, setError] = useState(null)
  const [uploading, setUploading] = useState(false)
  const [offlineIds, setOfflineIds] = useState(() => new Set())
  const fileInput = useRef(null)

  // které záznamy mají audio stažené pro offline (obsah cache 'audio-offline')
  useEffect(() => {
    if (typeof caches === 'undefined') return
    let alive = true
    caches
      .open('audio-offline')
      .then((c) => c.keys())
      .then((reqs) => {
        const ids = new Set()
        for (const req of reqs) {
          const m = req.url.match(/\/api\/records\/(\d+)\/audio/)
          if (m) ids.add(Number(m[1]))
        }
        if (alive) setOfflineIds(ids)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  const refresh = () => {
    api
      .listRecords()
      .then((data) => {
        setRecords(data)
        setError(null)
      })
      .catch((e) => setError(e.message))
  }

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, 3000)
    return () => clearInterval(timer)
  }, [])

  const upload = async (file) => {
    if (!file) return
    setUploading(true)
    try {
      const record = await api.uploadRecord(file)
      onOpen(record.id)
    } catch (e) {
      setError(`Upload selhal: ${e.message}`)
    } finally {
      setUploading(false)
      if (fileInput.current) fileInput.current.value = ''
    }
  }

  const remove = async (record) => {
    if (!confirm(`Smazat záznam „${record.nazev}" včetně audia?`)) return
    try {
      await api.deleteRecord(record.id)
      refresh()
    } catch (e) {
      setError(`Mazání selhalo: ${e.message}`)
    }
  }

  return (
    <div className="page">
      <header className="page-header">
        <div className="brand">
          <div className="brand-mark">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M12 3v18M7 8v8M17 8v8M2.5 11v2M21.5 11v2" />
            </svg>
          </div>
          <div>
            <h1>audio2text</h1>
            <p className="tagline">Přepis českých nahrávek s korekturou</p>
          </div>
        </div>
        <div className="header-actions">
          {user && (
            <span className="user-chip" title={user.email}>
              {user.picture && <img src={user.picture} alt="" />}
              {user.name}
              <a href="/auth/logout" title="Odhlásit se">
                ⏻
              </a>
            </span>
          )}
          <input
            ref={fileInput}
            type="file"
            accept="audio/*,.mp3,.m4a,.wav,.ogg,.flac,.aac,.wma,.opus"
            style={{ display: 'none' }}
            onChange={(e) => upload(e.target.files[0])}
          />
          <button
            className="primary"
            disabled={uploading}
            onClick={() => fileInput.current?.click()}
          >
            {uploading ? 'Nahrávám…' : '+ Nahrát audio'}
          </button>
        </div>
      </header>

      {error && <div className="error-box">{error}</div>}

      {records.length === 0 ? (
        <div className="empty-state">
          <span className="icon">🎙️</span>
          Zatím žádné záznamy.
          <br />
          Nahraj audio soubor — přepis se spustí automaticky.
        </div>
      ) : (
        <div className="card">
          <table className="records">
          <thead>
            <tr>
              <th>Název</th>
              <th>Stav</th>
              <th>Vytvořeno</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {records.map((r) => (
              <tr key={r.id} onClick={() => onOpen(r.id)}>
                <td className="name">
                  {r.nazev}
                  {offlineIds.has(r.id) && (
                    <span
                      className="offline-chip small"
                      title="Audio je stažené pro offline korekturu"
                    >
                      ⬇︎
                    </span>
                  )}
                </td>
                <td>
                  <StavBadge stav={r.stav} />
                  {r.stav === 'transcribing' && r.progress > 0 && (
                    <span className="muted small">
                      {' '}
                      {Math.round(r.progress * 100)} %
                      {r.eta_s != null && ` · zbývá ${formatEta(r.eta_s)}`}
                    </span>
                  )}
                  {(r.stav === 'transcribed' || r.stav === 'edited') &&
                    r.doba_prepisu != null && (
                      <span className="muted small" title="Jak dlouho trval přepis">
                        {' '}
                        ({formatDuration(r.doba_prepisu)})
                      </span>
                    )}
                  {r.stav === 'error' && r.chyba && (
                    <span className="muted small" title={r.chyba}>
                      {' '}
                      {r.chyba.slice(0, 60)}…
                    </span>
                  )}
                </td>
                <td className="muted">
                  {r.created_at ? new Date(r.created_at).toLocaleString('cs-CZ') : ''}
                </td>
                <td>
                  <button
                    className="danger small"
                    onClick={(e) => {
                      e.stopPropagation()
                      remove(r)
                    }}
                  >
                    Smazat
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
