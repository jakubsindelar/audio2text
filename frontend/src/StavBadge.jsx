const LABELS = {
  uploaded: 'Čeká na přepis',
  transcribing: 'Přepisuje se…',
  transcribed: 'Přepsáno',
  koriguje_se: 'Koriguje se',
  edited: 'Zkorigováno',
  error: 'Chyba',
  zastaveno: 'Zastaveno',
}

export function StavBadge({ stav }) {
  return <span className={`badge badge-${stav}`}>{LABELS[stav] ?? stav}</span>
}
