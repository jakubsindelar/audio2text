import { useEffect, useState } from 'react'
import { api } from './api.js'

export default function VoiceProfiles({ onClose }) {
  const [profiles, setProfiles] = useState([])
  const [jmeno, setJmeno] = useState('')
  const [file, setFile] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const load = () =>
    api.listVoiceProfiles().then(setProfiles).catch((e) => setError(e.message))
  useEffect(() => {
    load()
  }, [])

  const uploadSample = async () => {
    if (!jmeno.trim() || !file) return
    setBusy(true)
    setError(null)
    try {
      await api.createProfileFromSample(jmeno.trim(), file)
      setJmeno('')
      setFile(null)
      load()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id) => {
    if (!confirm('Smazat hlasový profil?')) return
    try {
      await api.deleteVoiceProfile(id)
      load()
    } catch (e) {
      setError(e.message)
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Hlasové profily</h3>
        <p className="muted small">
          Profily jsou uložené jen lokálně (hlasové otisky = citlivá data).
          Slouží k návrhu jmen mluvčích při přepisu.
        </p>
        {error && <div className="error-box">{error}</div>}
        {profiles.length === 0 ? (
          <p className="muted small">Zatím žádné profily.</p>
        ) : (
          <div className="profile-rows">
            {profiles.map((p) => (
              <div key={p.id} className="profile-row">
                <span>{p.jmeno}</span>
                <button className="small danger" onClick={() => remove(p.id)}>
                  Smazat
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="profile-add">
          <h4>Přidat ze vzorku</h4>
          <p className="muted small">Nahraj krátkou ukázku hlasu jedné osoby.</p>
          <input
            placeholder="Jméno"
            value={jmeno}
            onChange={(e) => setJmeno(e.target.value)}
          />
          <input
            type="file"
            accept="audio/*"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          <button
            className="primary"
            disabled={busy || !jmeno.trim() || !file}
            onClick={uploadSample}
          >
            {busy ? 'Zpracovávám… (chvíli to trvá)' : 'Vytvořit profil'}
          </button>
        </div>
        <div className="modal-actions">
          <button onClick={onClose}>Zavřít</button>
        </div>
      </div>
    </div>
  )
}
