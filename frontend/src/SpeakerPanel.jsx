export default function SpeakerPanel({ segments, mluvci, onRename, onPlaySample }) {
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
          </div>
        ))}
      </div>
    </div>
  )
}
