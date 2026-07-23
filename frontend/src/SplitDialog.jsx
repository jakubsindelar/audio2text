import { Fragment, useState } from 'react'

function formatTime(sec) {
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export default function SplitDialog({
  segment,
  speakers,
  speakerName,
  onConfirm,
  onCancel,
}) {
  const [pos, setPos] = useState(0)
  const [spA, setSpA] = useState(segment.speaker)
  const [spB, setSpB] = useState(segment.speaker)
  // nový mluvčí založený v tomto dialogu (např. když diarizace dva hlasy slepila)
  const [extraSpeaker, setExtraSpeaker] = useState(null)

  const text = segment.text
  // slova s jejich pozicí v textu — rozděluje se vždy na hranici slov
  const tokens = [...text.matchAll(/\S+/g)].map((m) => ({
    word: m[0],
    index: m.index,
  }))

  const partA = text.slice(0, pos).trimEnd()
  const partB = text.slice(pos).trimStart()
  const valid = partA.length > 0 && partB.length > 0

  // čas rozdělení úměrně pozici v textu
  const ratio = text.length > 0 ? pos / text.length : 0.5
  const mid = segment.start + (segment.end - segment.start) * ratio

  const options = [...speakers, ...(extraSpeaker ? [extraSpeaker] : [])]
  const showSpeakers = options.length > 0 || segment.speaker

  const nextSpeakerLabel = () => {
    const numbers = options
      .map((sp) => Number(/^Mluvčí (\d+)$/.exec(sp)?.[1]))
      .filter((n) => !Number.isNaN(n))
    return `Mluvčí ${numbers.length ? Math.max(...numbers) + 1 : options.length + 1}`
  }

  const handleSpeaker = (setter) => (e) => {
    let value = e.target.value || null
    if (value === '__novy__') {
      value = extraSpeaker ?? nextSpeakerLabel()
      setExtraSpeaker(value)
    }
    setter(value)
  }

  const speakerSelect = (value, setter) => (
    <select className="speaker-select" value={value ?? ''} onChange={handleSpeaker(setter)}>
      {options.map((sp) => (
        <option key={sp} value={sp}>
          {speakerName(sp)}
        </option>
      ))}
      <option value="__novy__">+ nový mluvčí</option>
    </select>
  )

  return (
    <div className="modal-overlay" onClick={onCancel}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>Rozdělit větu</h3>
        <p className="muted small">
          Klikni mezi slova — v místě rozdělení se objeví kurzor:
        </p>
        <div className="split-words">
          {tokens.map((tok, k) => (
            <Fragment key={k}>
              {k > 0 && (
                <span
                  className={`split-gap ${pos === tok.index ? 'active' : ''}`}
                  title="Rozdělit zde"
                  onClick={() => setPos(tok.index)}
                />
              )}
              <span
                className="split-word"
                title={k > 0 ? 'Rozdělit před tímto slovem' : ''}
                onClick={() => k > 0 && setPos(tok.index)}
              >
                {tok.word}
              </span>
            </Fragment>
          ))}
        </div>
        {valid ? (
          <div className="split-preview">
            <div className="split-part">
              <div className="split-part-head">
                <span className="time">
                  {formatTime(segment.start)}–{formatTime(mid)}
                </span>
                {showSpeakers && speakerSelect(spA, setSpA)}
              </div>
              {partA}
            </div>
            <div className="split-part">
              <div className="split-part-head">
                <span className="time">
                  {formatTime(mid)}–{formatTime(segment.end)}
                </span>
                {showSpeakers && speakerSelect(spB, setSpB)}
              </div>
              {partB}
            </div>
          </div>
        ) : (
          <p className="muted small">Zatím není zvolené místo rozdělení.</p>
        )}
        {(segment.edited_text || segment.approved) && (
          <p className="muted small">
            ⚠ Korektura a schválení této věty se rozdělením zruší.
          </p>
        )}
        <div className="modal-actions">
          <button onClick={onCancel}>Zrušit</button>
          <button
            className="primary"
            disabled={!valid}
            onClick={() => onConfirm(pos, spA, spB)}
          >
            Rozdělit
          </button>
        </div>
      </div>
    </div>
  )
}
