import { useState } from 'react'

export default function ExportDialog({ recordId, onClose }) {
  const [rezim, setRezim] = useState('cisty') // 'cisty' | 'parametry'
  const [withSpeakers, setWithSpeakers] = useState(true)
  const [withTimes, setWithTimes] = useState(false)
  const [withSections, setWithSections] = useState(true)

  const download = () => {
    const params = rezim === 'parametry'
    const speakers = params && withSpeakers ? 1 : 0
    const times = params && withTimes ? 1 : 0
    const sections = params && withSections ? 1 : 0
    window.open(
      `/api/records/${recordId}/export?speakers=${speakers}&times=${times}&sections=${sections}`,
      '_blank',
    )
    onClose()
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Export přepisu (TXT, UTF-8)</h3>
        <div className="export-options">
          <label className="export-option">
            <input
              type="radio"
              name="rezim"
              checked={rezim === 'cisty'}
              onChange={() => setRezim('cisty')}
            />
            <span>
              <strong>Čistý text</strong>
              <span className="muted small"> — jen souvislý text, bez mluvčích a časů</span>
            </span>
          </label>
          <label className="export-option">
            <input
              type="radio"
              name="rezim"
              checked={rezim === 'parametry'}
              onChange={() => setRezim('parametry')}
            />
            <span>
              <strong>S parametry</strong>
              <span className="muted small"> — vyber, co má export obsahovat</span>
            </span>
          </label>
          {rezim === 'parametry' && (
            <div className="export-sub">
              <label className="export-option">
                <input
                  type="checkbox"
                  checked={withSpeakers}
                  onChange={(e) => setWithSpeakers(e.target.checked)}
                />
                <span>Mluvčí (odstavce podle mluvčího)</span>
              </label>
              <label className="export-option">
                <input
                  type="checkbox"
                  checked={withTimes}
                  onChange={(e) => setWithTimes(e.target.checked)}
                />
                <span>Časy v audio stopě ([0:00–0:05] u každé věty)</span>
              </label>
              <label className="export-option">
                <input
                  type="checkbox"
                  checked={withSections}
                  onChange={(e) => setWithSections(e.target.checked)}
                />
                <span>Úseky (názvy úseků jako nadpisy)</span>
              </label>
            </div>
          )}
        </div>
        <div className="modal-actions">
          <button onClick={onClose}>Zrušit</button>
          <button className="primary" onClick={download}>
            Stáhnout TXT
          </button>
        </div>
      </div>
    </div>
  )
}
