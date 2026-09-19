const FAZE_LABELS = {
  prevod: 'Připravuji audio…',
  model: 'Načítám model…',
  prepis: 'Přepisuji…',
  diarizace: 'Rozlišuji mluvčí…',
}

export function formatEta(seconds) {
  if (seconds == null) return null
  if (seconds < 60) return 'necelou minutu'
  const min = Math.round(seconds / 60)
  return `~${min} min`
}

export function formatDuration(seconds) {
  if (seconds == null) return null
  if (seconds < 60) return `${seconds} s`
  const min = Math.floor(seconds / 60)
  const sec = seconds % 60
  return `${min} min ${sec} s`
}

export function TranscribeProgress({ record, onCancel, busy }) {
  const pct = Math.round((record.progress ?? 0) * 100)
  const eta = formatEta(record.eta_s)
  const label = FAZE_LABELS[record.faze] ?? 'Čeká ve frontě…'
  // faze je vyplněná, jen když se reálně počítá (jinak se čeká ve frontě)
  const working = record.faze != null

  return (
    <div className="progress-box">
      <div className="progress-bar">
        <div className="progress-fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="progress-info">
        <span>
          <span className="spinner" />
          {label}
        </span>
        <span className="muted">
          {/* procenta ukazuj vždy; když ETA ještě není, hlaš „výpočet času…" */}
          {`${pct} %`}
          {eta ? ` · zbývá ${eta}` : working ? ' · výpočet času…' : ''}
        </span>
      </div>
      <div className="progress-actions">
        <button className="danger" onClick={onCancel} disabled={busy}>
          ■ Zastavit
        </button>
      </div>
    </div>
  )
}
