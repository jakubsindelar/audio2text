import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api.js'
import { StavBadge } from './StavBadge.jsx'
import { TranscribeProgress, formatDuration } from './Progress.jsx'
import SpeakerPanel from './SpeakerPanel.jsx'
import SplitDialog from './SplitDialog.jsx'
import ExportDialog from './ExportDialog.jsx'

function formatTime(sec) {
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export default function RecordDetail({ id, onBack }) {
  const [record, setRecord] = useState(null)
  const [nazev, setNazev] = useState('')
  const [segments, setSegments] = useState([])
  const [mluvci, setMluvci] = useState({})
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const [currentIndex, setCurrentIndex] = useState(-1)
  const [ctrlBusy, setCtrlBusy] = useState(false)
  const [filterSpeaker, setFilterSpeaker] = useState('')
  const [filterStav, setFilterStav] = useState('')
  const [splitIndex, setSplitIndex] = useState(null)
  const [exportOpen, setExportOpen] = useState(false)

  const audioRef = useRef(null)
  const stopAtRef = useRef(null)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  // verze editace — save nesmí přepsat změny provedené během ukládání
  const versionRef = useRef(0)

  const markDirty = () => {
    versionRef.current += 1
    setDirty(true)
  }

  const load = useCallback(() => {
    api
      .getRecord(id)
      .then((data) => {
        setRecord(data)
        // rozeditovaný stav nepřepisovat pollingem
        if (!dirtyRef.current) {
          setNazev(data.nazev)
          setSegments(data.segmenty ?? [])
          setMluvci(data.mluvci ?? {})
        }
        setError(null)
      })
      .catch((e) => setError(e.message))
  }, [id])

  useEffect(() => {
    load()
  }, [load])

  const transcribing =
    record && (record.stav === 'uploaded' || record.stav === 'transcribing')

  useEffect(() => {
    if (!transcribing) return
    const timer = setInterval(load, 3000)
    return () => clearInterval(timer)
  }, [transcribing, load])

  const save = useCallback(async () => {
    const version = versionRef.current
    setSaving(true)
    try {
      const data = await api.updateRecord(id, { nazev, segmenty: segments, mluvci })
      setRecord(data)
      // uložit se mohlo stihnout míň, než uživatel mezitím naklikal
      if (versionRef.current === version) setDirty(false)
      setError(null)
    } catch (e) {
      setError(`Uložení selhalo: ${e.message}`)
    } finally {
      setSaving(false)
    }
  }, [id, nazev, segments, mluvci])

  // autosave 2,5 s po poslední změně (schvalování po větách = stovky kliků)
  useEffect(() => {
    if (!dirty) return
    const timer = setTimeout(save, 2500)
    return () => clearTimeout(timer)
  }, [dirty, save])

  const onTimeUpdate = () => {
    const audio = audioRef.current
    if (!audio) return
    const t = audio.currentTime
    if (stopAtRef.current !== null && t >= stopAtRef.current) {
      audio.pause()
      stopAtRef.current = null
    }
    setCurrentIndex(segments.findIndex((s) => t >= s.start && t < s.end))
  }

  const playSegment = (seg) => {
    const audio = audioRef.current
    if (!audio) return
    audio.currentTime = seg.start
    stopAtRef.current = seg.end
    audio.play()
  }

  const updateSegment = (index, patch) => {
    setSegments((prev) => prev.map((s, i) => (i === index ? { ...s, ...patch } : s)))
    markDirty()
  }

  const setEditedText = (index, value) => {
    if (segments[index].approved) return // schválená věta je zamčená
    updateSegment(index, { edited_text: value })
  }

  const approveAll = () => {
    if (
      !confirm(
        'Schválit všechny věty? Věty s korekturou se schválí v opravené podobě, ostatní v originále.',
      )
    ) {
      return
    }
    setSegments((prev) =>
      prev.map((s) => (s.excluded || s.approved ? s : { ...s, approved: true })),
    )
    markDirty()
  }

  const clearAllEdits = () => {
    if (
      !confirm(
        'Zrušit všechny korektury? Texty v pravém sloupci se smažou a schválení oprav se zruší.',
      )
    ) {
      return
    }
    setSegments((prev) =>
      prev.map((s) =>
        s.edited_text ? { ...s, edited_text: null, approved: false } : s,
      ),
    )
    markDirty()
  }

  const takeToEdit = (index) => {
    const seg = segments[index]
    if (!seg.edited_text && !seg.approved) {
      updateSegment(index, { edited_text: seg.text })
    }
  }

  const toggleApprove = (index) =>
    updateSegment(index, { approved: !segments[index].approved })

  const toggleExclude = (index) =>
    // vynechaná věta nepotřebuje schválení — případné se ruší
    updateSegment(index, {
      excluded: !segments[index].excluded,
      approved: false,
    })

  const splitSegment = (index, pos, speakerA, speakerB) => {
    const seg = segments[index]
    const partA = seg.text.slice(0, pos).trimEnd()
    const partB = seg.text.slice(pos).trimStart()
    if (!partA || !partB) return
    const ratio = pos / seg.text.length
    const mid = Math.round((seg.start + (seg.end - seg.start) * ratio) * 100) / 100
    const common = { edited_text: null, approved: false }
    setSegments((prev) => [
      ...prev.slice(0, index),
      { ...seg, ...common, end: mid, text: partA, speaker: speakerA ?? seg.speaker },
      { ...seg, ...common, start: mid, text: partB, speaker: speakerB ?? seg.speaker },
      ...prev.slice(index + 1),
    ])
    setSplitIndex(null)
    markDirty()
  }

  const renameSpeaker = (speaker, name) => {
    setMluvci((prev) => ({ ...prev, [speaker]: name }))
    markDirty()
  }

  const control = async (fn, confirmText) => {
    if (confirmText && !confirm(confirmText)) return
    setCtrlBusy(true)
    try {
      await fn(id)
      load()
      setError(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setCtrlBusy(false)
    }
  }

  const retranscribe = async () => {
    if (
      !confirm(
        'Spustit přepis znovu? Původní přepis (a po uložení i korektura) bude nahrazen.',
      )
    ) {
      return
    }
    try {
      const data = await api.retranscribe(id)
      setRecord(data)
      setDirty(false)
      setError(null)
    } catch (e) {
      setError(e.message)
    }
  }

  if (!record) {
    return (
      <div className="page">
        {error ? <div className="error-box">{error}</div> : <p>Načítám…</p>}
        <button onClick={onBack}>← Zpět</button>
      </div>
    )
  }

  const speakerName = (sp) => mluvci[sp] || sp
  // vynechané věty se do schvalování nepočítají
  const relevant = segments.filter((s) => !s.excluded)
  const approvedCount = relevant.filter((s) => s.approved).length
  const excludedCount = segments.length - relevant.length
  const allApproved = relevant.length > 0 && approvedCount === relevant.length

  const speakers = [...new Set(segments.map((s) => s.speaker).filter(Boolean))]
  const matchesStav = (seg) => {
    if (filterStav === 'schvaleno') return seg.approved && !seg.excluded
    if (filterStav === 'keSchvaleni') return !seg.approved && !seg.excluded
    if (filterStav === 'vynechano') return !!seg.excluded
    return true
  }
  // filtr drží páry sloupců pohromadě — filtruje se seznam indexů
  const visible = segments
    .map((seg, i) => ({ seg, i }))
    .filter(
      ({ seg }) =>
        (!filterSpeaker || seg.speaker === filterSpeaker) && matchesStav(seg),
    )
  const filtered = filterSpeaker !== '' || filterStav !== ''

  return (
    <div className="page wide">
      <header className="page-header">
        <div className="header-left">
          <button className="ghost" onClick={onBack}>
            ← Zpět
          </button>
          <input
            className="title-input"
            value={nazev}
            onChange={(e) => {
              setNazev(e.target.value)
              markDirty()
            }}
          />
          <StavBadge stav={record.stav} />
          {record.doba_prepisu != null && !transcribing && (
            <span className="muted small" title="Jak dlouho trval přepis">
              přepis trval {formatDuration(record.doba_prepisu)}
            </span>
          )}
        </div>
        <div className="header-actions">
          <button onClick={retranscribe} disabled={transcribing}>
            Přepsat znovu
          </button>
          <button
            onClick={() => setExportOpen(true)}
            disabled={!allApproved}
            title={
              allApproved
                ? 'Stáhnout kompletní přepis jako TXT'
                : 'Export se odemkne, až budou všechny věty schválené'
            }
          >
            Export TXT
          </button>
          <button className="primary" onClick={save} disabled={!dirty || saving}>
            {saving ? 'Ukládám…' : dirty ? 'Uložit' : 'Uloženo'}
          </button>
        </div>
      </header>

      {error && <div className="error-box">{error}</div>}
      {record.stav === 'error' && (
        <div className="error-box">Přepis selhal: {record.chyba}</div>
      )}

      <div className="player-card">
        <audio
          ref={audioRef}
          controls
          src={`/api/records/${id}/audio`}
          className="player"
          onTimeUpdate={onTimeUpdate}
        />
      </div>

      {transcribing ? (
        <TranscribeProgress
          record={record}
          busy={ctrlBusy}
          onCancel={() =>
            control(
              api.cancelRecord,
              'Zastavit přepis? Rozpracovaný průběh se zahodí, přepis půjde spustit znovu od začátku.',
            )
          }
        />
      ) : segments.length === 0 ? (
        <p className="muted">
          {record.stav === 'zastaveno'
            ? 'Přepis byl zastaven. Spustíš ho znovu tlačítkem „Přepsat znovu".'
            : 'Zatím žádné segmenty.'}
        </p>
      ) : (
        <>
          <SpeakerPanel
            segments={segments}
            mluvci={mluvci}
            onRename={renameSpeaker}
            onPlaySample={playSegment}
          />
          <div className="editor-toolbar">
            <span className={`approval-chip ${allApproved ? 'done' : ''}`}>
              ✓ Schváleno {approvedCount}/{relevant.length}
              {excludedCount > 0 && ` · vynecháno ${excludedCount}`}
            </span>
            <button
              className="small"
              onClick={approveAll}
              disabled={allApproved}
              title="Schválí všechny nevynechané věty najednou"
            >
              ✓ Schválit vše
            </button>
            <button
              className="small danger"
              onClick={clearAllEdits}
              disabled={!segments.some((s) => s.edited_text)}
            >
              Zrušit všechny korektury
            </button>
            <span className="filter-group">
              <label className="muted small">Filtr:</label>
              <select
                value={filterSpeaker}
                onChange={(e) => setFilterSpeaker(e.target.value)}
              >
                <option value="">všichni mluvčí</option>
                {speakers.map((sp) => (
                  <option key={sp} value={sp}>
                    {speakerName(sp)}
                  </option>
                ))}
              </select>
              <select
                value={filterStav}
                onChange={(e) => setFilterStav(e.target.value)}
              >
                <option value="">vše</option>
                <option value="keSchvaleni">ke schválení</option>
                <option value="schvaleno">schválené</option>
                <option value="vynechano">vynechané</option>
              </select>
              {filtered && (
                <span className="muted small">
                  {visible.length} z {segments.length}
                </span>
              )}
            </span>
            <span className="muted small">
              Klik na segment vlevo přehraje odpovídající úsek audia.
            </span>
          </div>
          {visible.length === 0 ? (
            <p className="muted">Filtru neodpovídá žádný segment.</p>
          ) : (
            <div className="editor-rows">
              <div className="editor-head">
                <h2>Originální přepis</h2>
                <h2>Korektura</h2>
              </div>
              {visible.map(({ seg, i }) => (
                <div key={i} className="editor-row">
                  <div
                    className={`segment ${i === currentIndex ? 'active' : ''} ${
                      seg.approved ? 'approved' : ''
                    } ${seg.excluded ? 'excluded' : ''}`}
                    onClick={() => playSegment(seg)}
                  >
                    <div className="segment-meta">
                      <span className="time">
                        {formatTime(seg.start)}–{formatTime(seg.end)}
                      </span>
                      {seg.speaker && (
                        <span className="speaker">{speakerName(seg.speaker)}</span>
                      )}
                      {seg.approved && <span className="ok-check">✓</span>}
                      {seg.excluded && (
                        <span className="muted small">nebude v přepisu</span>
                      )}
                    </div>
                    <div className="segment-text">{seg.text}</div>
                    <div
                      className="segment-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        className="small"
                        title="Zkopírovat větu do políčka pro úpravy"
                        onClick={() => takeToEdit(i)}
                        disabled={!!seg.edited_text || seg.approved || seg.excluded}
                      >
                        Převzít
                      </button>
                      <button
                        className={`small ${seg.approved ? 'approve-on' : ''}`}
                        title={
                          seg.approved
                            ? 'Schváleno — odemkneš tlačítkem Odblokovat u korektury'
                            : 'Schválit větu (originál, nebo korekturu, pokud je vyplněná)'
                        }
                        onClick={() => toggleApprove(i)}
                        disabled={seg.approved || seg.excluded}
                      >
                        {seg.approved ? '✓ Schváleno' : 'Schválit'}
                      </button>
                      <button
                        className="small"
                        title="Rozdělit větu na dvě"
                        onClick={() => setSplitIndex(i)}
                        disabled={seg.approved || seg.excluded}
                      >
                        Rozdělit
                      </button>
                      <button
                        className={`small ${seg.excluded ? 'danger' : ''}`}
                        title={
                          seg.excluded
                            ? 'Vrátit větu zpět do přepisu'
                            : 'Věta se nedostane do výsledného přepisu (exportu)'
                        }
                        onClick={() => toggleExclude(i)}
                      >
                        {seg.excluded ? 'Vrátit do přepisu' : 'Nepřidávat'}
                      </button>
                    </div>
                  </div>
                  <div
                    className={`segment editable ${
                      i === currentIndex ? 'active' : ''
                    } ${seg.approved ? 'approved' : ''} ${
                      seg.excluded ? 'excluded' : ''
                    }`}
                  >
                    <textarea
                      rows={2}
                      placeholder={
                        seg.excluded
                          ? '(věta je vynechaná z přepisu)'
                          : '(bez korektury — použije se originál)'
                      }
                      value={seg.edited_text ?? ''}
                      disabled={seg.approved || seg.excluded}
                      onChange={(e) => setEditedText(i, e.target.value)}
                    />
                    <div className="segment-actions">
                      <button
                        className="small"
                        title={
                          seg.approved
                            ? 'Odemknout korekturu pro další úpravy'
                            : 'Korektura není zamčená'
                        }
                        onClick={() => toggleApprove(i)}
                        disabled={!seg.approved}
                      >
                        Odblokovat
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          {exportOpen && (
            <ExportDialog recordId={id} onClose={() => setExportOpen(false)} />
          )}
          {splitIndex !== null && segments[splitIndex] && (
            <SplitDialog
              segment={segments[splitIndex]}
              speakers={speakers}
              speakerName={speakerName}
              onConfirm={(pos, spA, spB) => splitSegment(splitIndex, pos, spA, spB)}
              onCancel={() => setSplitIndex(null)}
            />
          )}
        </>
      )}
    </div>
  )
}
