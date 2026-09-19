export default function SpeakerPanel({
  segments,
  mluvci,
  onRename,
  onReassign,
  onPlaySample,
  navrhy = {},
  embedKeys = [],
  onSaveProfile,
}) {
  const speakers = []
  const seen = new Set()
  for (const seg of segments) {
    if (seg.speaker && !seen.has(seg.speaker)) {
      seen.add(seg.speaker)
      speakers.push(seg.speaker)
    }
  }
  if (speakers.length === 0) return null

  // ukázka = nejdelší segment daného mluvčího (nejvíc řeči na poslech)
  const sampleFor = (speaker) =>
    segments
      .filter((s) => s.speaker === speaker)
      .reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a))

  return (
    <div className="speaker-panel">
      <h2>Mluvčí</h2>
      <div className="speaker-rows">
        {speakers.map((sp) => (
          <div key={sp} className="speaker-row">
            <button
              className="small"
              title={`Přehrát ukázku (${sp})`}
              onClick={() => onPlaySample(sampleFor(sp))}
            >
              ▶ Ukázka
            </button>
            <span className="muted small speaker-orig">{sp}</span>
            <input
              placeholder="pojmenovat…"
              value={mluvci[sp] ?? ''}
              onChange={(e) => onRename(sp, e.target.value)}
            />
            {onReassign && speakers.length > 1 && (
              <select
                className="speaker-select"
                value=""
                title="Přeřadit všechny segmenty tohoto mluvčího na jiného (oprava diarizace)"
                onChange={(e) => {
                  if (e.target.value) onReassign(sp, e.target.value)
                  e.target.value = ''
                }}
              >
                <option value="">přeřadit vše na…</option>
                {speakers
                  .filter((o) => o !== sp)
                  .map((o) => (
                    <option key={o} value={o}>
                      {mluvci[o] || o}
                    </option>
                  ))}
              </select>
            )}
            {navrhy[sp] && (mluvci[sp] || '') !== navrhy[sp].jmeno && (
              <button
                className="small suggestion"
                title={`Rozpoznáno z hlasu (${Math.round(
                  navrhy[sp].score * 100,
                )} % shoda) — klikni pro použití`}
                onClick={() => onRename(sp, navrhy[sp].jmeno)}
              >
                ✓ {navrhy[sp].jmeno}?
              </button>
            )}
            {onSaveProfile && embedKeys.includes(sp) && (
              <button
                className="small"
                title="Uložit hlas tohoto mluvčího jako profil (pro rozpoznání v dalších nahrávkách)"
                disabled={!(mluvci[sp] && mluvci[sp].trim())}
                onClick={() => onSaveProfile(sp)}
              >
                💾 Profil
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
