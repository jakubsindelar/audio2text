import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api.js'
import { enqueue, flush } from './offline/sync.js'
import { StavBadge } from './StavBadge.jsx'
import { TranscribeProgress, formatDuration } from './Progress.jsx'
import SpeakerPanel from './SpeakerPanel.jsx'
import SplitDialog from './SplitDialog.jsx'
import ExportDialog from './ExportDialog.jsx'
import VoiceProfiles from './VoiceProfiles.jsx'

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
  const [queued, setQueued] = useState(false) // korektura čeká ve frontě (offline)
  const [offlineAudio, setOfflineAudio] = useState(false) // audio nacachované pro offline
  const [audioBusy, setAudioBusy] = useState(false)
  const [error, setError] = useState(null)
  const [currentIndex, setCurrentIndex] = useState(-1)
  const [ctrlBusy, setCtrlBusy] = useState(false)
  const [filterSpeaker, setFilterSpeaker] = useState('')
  const [filterStav, setFilterStav] = useState('')
  const [splitIndex, setSplitIndex] = useState(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [pocetMluvcich, setPocetMluvcich] = useState('') // V3a: počet mluvčích (prázdné = auto)
  const [profilesOpen, setProfilesOpen] = useState(false) // V3b: modal profilů
  const [expanded, setExpanded] = useState(() => new Set()) // rozbalené úseky (klíč = start prvního segmentu); výchozí = vše sbalené

  const audioRef = useRef(null)
  const stopAtRef = useRef(null)
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty
  // verze editace — save nesmí přepsat změny provedené během ukládání
  const versionRef = useRef(0)
  // sledování přehrávání: poslední index, na který se odrolovalo (ať se neroluje pořád dokola)
  const lastScrolledRef = useRef(-1)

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
          setPocetMluvcich(
            data.pocet_mluvcich != null ? String(data.pocet_mluvcich) : '',
          )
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
    const payload = {
      nazev,
      segmenty: segments,
      mluvci,
      pocet_mluvcich: pocetMluvcich === '' ? null : Number(pocetMluvcich),
    }
    setSaving(true)
    try {
      const data = await api.updateRecord(id, payload)
      setRecord(data)
      // uložit se mohlo stihnout míň, než uživatel mezitím naklikal
      if (versionRef.current === version) setDirty(false)
      setQueued(false)
      setError(null)
      flush() // jsme prokazatelně online → vyprázdni případnou frontu
    } catch (e) {
      if (e.offline) {
        // offline → ulož snapshot do fronty a synchronizuj po připojení.
        // (nefrontujeme během běžícího přepisu — tam není co korigovat)
        if (record && record.stav !== 'uploaded' && record.stav !== 'transcribing') {
          try {
            await enqueue(id, payload)
            if (versionRef.current === version) setDirty(false)
            setQueued(true)
            setError(null)
          } catch (qe) {
            setError(`Uložení do fronty selhalo: ${qe.message}`)
          }
        }
      } else {
        setError(`Uložení selhalo: ${e.message}`)
      }
    } finally {
      setSaving(false)
    }
  }, [id, nazev, segments, mluvci, pocetMluvcich, record])

  // autosave 2,5 s po poslední změně (schvalování po větách = stovky kliků)
  useEffect(() => {
    if (!dirty) return
    const timer = setTimeout(save, 2500)
    return () => clearTimeout(timer)
  }, [dirty, save])

  // po propsání fronty na server (background sync) uklidit „čeká na spojení"
  useEffect(() => {
    const onFlushed = (e) => {
      if (e.detail?.ids?.includes(id)) {
        setQueued(false)
        if (!dirtyRef.current) load() // dotáhni serverem přepočtený stav
      }
    }
    window.addEventListener('outbox-flushed', onFlushed)
    return () => window.removeEventListener('outbox-flushed', onFlushed)
  }, [id, load])

  // offline audio: dostupnost v cache + stažení/odebrání
  const audioUrl = `/api/records/${id}/audio`
  const offlineSupported =
    typeof caches !== 'undefined' && 'serviceWorker' in navigator

  const checkOfflineAudio = useCallback(async () => {
    if (!offlineSupported) return
    try {
      const cache = await caches.open('audio-offline')
      const hit = await cache.match(audioUrl, {
        ignoreVary: true,
        ignoreSearch: true,
      })
      setOfflineAudio(!!hit)
    } catch {
      /* cache nedostupná */
    }
  }, [audioUrl, offlineSupported])

  useEffect(() => {
    checkOfflineAudio()
  }, [checkOfflineAudio])

  const downloadOffline = async () => {
    setAudioBusy(true)
    try {
      const res = await fetch(audioUrl) // celé (200) → SW CacheFirst uloží
      await res.blob() // dočti tělo, ať je stažení kompletní
      setOfflineAudio(true)
      await checkOfflineAudio()
    } catch (e) {
      setError(`Stažení pro offline selhalo: ${e.message}`)
    } finally {
      setAudioBusy(false)
    }
  }

  const removeOffline = async () => {
    setAudioBusy(true)
    try {
      const cache = await caches.open('audio-offline')
      await cache.delete(audioUrl, { ignoreVary: true, ignoreSearch: true })
      setOfflineAudio(false)
    } catch (e) {
      setError(`Odebrání z offline selhalo: ${e.message}`)
    } finally {
      setAudioBusy(false)
    }
  }

  // sledování přehrávání: rozbal úsek, ve kterém je právě přehrávaný segment
  useEffect(() => {
    if (currentIndex < 0) return
    const [s] = runBounds(segments, currentIndex)
    const startSeg = segments[s]
    if (startSeg && startSeg.section != null) {
      const key = startSeg.start
      setExpanded((prev) => (prev.has(key) ? prev : new Set(prev).add(key)))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentIndex])

  // …a odroluj na něj (po případném rozbalení). Jen při skutečné změně segmentu.
  useEffect(() => {
    if (currentIndex < 0 || lastScrolledRef.current === currentIndex) return
    const active = document.querySelector('.editor-rows .segment.active')
    const row = active && active.closest('.editor-row')
    if (!row) return // řádek ještě není v DOM (úsek se právě rozbaluje) — doběhne po rozbalení
    row.scrollIntoView({ block: 'center', behavior: 'smooth' })
    lastScrolledRef.current = currentIndex
  }, [currentIndex, expanded])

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

  const speakerLabelsList = () => [
    ...new Set(segments.map((s) => s.speaker).filter(Boolean)),
  ]

  const nextSpeakerLabel = () => {
    const list = speakerLabelsList()
    const nums = list
      .map((sp) => Number(/^Mluvčí (\d+)$/.exec(sp)?.[1]))
      .filter((n) => !Number.isNaN(n))
    return `Mluvčí ${nums.length ? Math.max(...nums) + 1 : list.length + 1}`
  }

  // V2: změna mluvčího u jednoho segmentu (metadata — neruší korekturu ani schválení)
  const changeSpeaker = (index, value) => {
    let sp = value || null
    if (value === '__novy__') sp = nextSpeakerLabel()
    updateSegment(index, { speaker: sp })
  }

  // V2: hromadné přeřazení všech segmentů jednoho mluvčího na jiného
  const reassignSpeaker = (from, to) => {
    if (!to || from === to) return
    if (
      !confirm(
        `Přeřadit všechny segmenty „${speakerName(from)}" na „${speakerName(to)}"?`,
      )
    ) {
      return
    }
    setSegments((prev) =>
      prev.map((s) => (s.speaker === from ? { ...s, speaker: to } : s)),
    )
    markDirty()
  }

  // V4: sloučit segment s následujícím — mluvčí prvního, sloučená korektura, schválení se ruší
  const mergeWithNext = (index) => {
    setSegments((prev) => {
      if (index < 0 || index >= prev.length - 1) return prev
      const a = prev[index]
      const b = prev[index + 1]
      const join = (x, y) => `${x} ${y}`.replace(/\s+/g, ' ').trim()
      const hadEdit = a.edited_text || b.edited_text
      const merged = {
        ...a,
        end: b.end,
        text: join(a.text, b.text),
        edited_text: hadEdit
          ? join(a.edited_text ?? a.text, b.edited_text ?? b.text)
          : null,
        approved: false,
        speaker: a.speaker ?? b.speaker,
      }
      return [...prev.slice(0, index), merged, ...prev.slice(index + 2)]
    })
    markDirty()
  }

  // V1: pojmenované úseky — úsek je souvislý běh segmentů se stejným názvem (section).
  // Rozsah běhu obsahujícího `idx` (podle stejné hodnoty section, včetně null).
  const runBounds = (arr, idx) => {
    const t = arr[idx]?.section ?? null
    let s = idx
    let e = idx
    while (s > 0 && (arr[s - 1].section ?? null) === t) s--
    while (e < arr.length - 1 && (arr[e + 1].section ?? null) === t) e++
    return [s, e]
  }
  const runLenAt = (arr, idx) => {
    const [s, e] = runBounds(arr, idx)
    return e - s + 1
  }
  const nextSectionTitle = () => {
    const titles = new Set(segments.map((s) => s.section).filter(Boolean))
    let n = titles.size + 1
    while (titles.has(`Úsek ${n}`)) n++
    return `Úsek ${n}`
  }
  const toggleSection = (key) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      next.has(key) ? next.delete(key) : next.add(key)
      return next
    })
  // po posunu začátku se změní klíč (start prvního segmentu) → přenes stav rozbalení
  const remapExpanded = (oldKey, newKey) =>
    setExpanded((prev) => {
      if (oldKey === newKey || !prev.has(oldKey)) return prev
      const next = new Set(prev)
      next.delete(oldKey)
      next.add(newKey)
      return next
    })

  // „+ Úsek" — od tohoto segmentu do konce jeho aktuálního běhu založí nový úsek
  // (na nezařazeném textu vezme vše po další úsek/konec; uvnitř úseku ho rozdělí).
  const startSection = (index) => {
    const title = nextSectionTitle()
    setSegments((prev) => {
      const cur = prev[index]?.section ?? null
      const next = prev.slice()
      for (let k = index; k < next.length && (next[k].section ?? null) === cur; k++) {
        next[k] = { ...next[k], section: title }
      }
      return next
    })
    markDirty()
  }
  // přejmenování/zrušení působí na celý běh (aby úsek zůstal jednolitý)
  const relabelRun = (index, value) => {
    setSegments((prev) => {
      const [s, e] = runBounds(prev, index)
      const next = prev.slice()
      for (let k = s; k <= e; k++) next[k] = { ...next[k], section: value }
      return next
    })
    markDirty()
  }
  const setSectionTitle = (index, value) => relabelRun(index, value)
  const removeSection = (index) => relabelRun(index, null)

  // posun hranice úseku o jeden segment. edge: 'start'|'end', dir: -1 (dřív) | +1 (později)
  const moveSectionBoundary = (index, edge, dir) => {
    const arr = segments
    const [s, e] = runBounds(arr, index)
    const title = arr[s].section
    let targetIdx
    let targetVal
    let oldKey
    let newKey
    if (edge === 'start' && dir === -1) {
      // úsek začne dřív — pohltí předchozí segment
      if (s === 0) return
      if (arr[s - 1].section && runLenAt(arr, s - 1) === 1) return // jednosegmentový úsek by zmizel
      targetIdx = s - 1
      targetVal = title
      oldKey = arr[s].start
      newKey = arr[s - 1].start
    } else if (edge === 'start' && dir === +1) {
      // úsek začne později — první segment vypadne (připojí se k předchozímu úseku/nezařazeno)
      if (e <= s) return
      targetIdx = s
      targetVal = s > 0 ? arr[s - 1].section ?? null : null
      oldKey = arr[s].start
      newKey = arr[s + 1].start
    } else if (edge === 'end' && dir === +1) {
      // úsek skončí později — pohltí následující segment
      if (e >= arr.length - 1) return
      if (arr[e + 1].section && runLenAt(arr, e + 1) === 1) return
      targetIdx = e + 1
      targetVal = title
    } else {
      // konec dřív — poslední segment vypadne
      if (e <= s) return
      targetIdx = e
      targetVal = e < arr.length - 1 ? arr[e + 1].section ?? null : null
    }
    setSegments((prev) =>
      prev.map((sg, k) => (k === targetIdx ? { ...sg, section: targetVal } : sg)),
    )
    if (oldKey != null && newKey != null) remapExpanded(oldKey, newKey)
    markDirty()
  }

  // V3b: ulož hlas mluvčího jako profil (z aktuálního přepisu)
  const saveProfile = async (sp) => {
    const jmeno = (mluvci[sp] || '').trim()
    if (!jmeno) return
    try {
      await api.createProfileFromRecord({ record_id: id, speaker: sp, jmeno })
      alert(`Hlasový profil „${jmeno}" uložen.`)
    } catch (e) {
      setError(e.message)
    }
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

  // úseky ve viditelném seznamu: pro každou pozici pozice začátku jejího běhu (-1 = nezařazeno)
  const visSec = (p) =>
    p >= 0 && p < visible.length ? visible[p].seg.section ?? null : null
  const runStartOf = []
  const runLenFrom = {} // pozice začátku → počet viditelných členů
  for (let p = 0; p < visible.length; p++) {
    if (visSec(p) && visSec(p) === visSec(p - 1)) runStartOf[p] = runStartOf[p - 1]
    else if (visSec(p)) runStartOf[p] = p
    else runStartOf[p] = -1
    if (runStartOf[p] >= 0)
      runLenFrom[runStartOf[p]] = (runLenFrom[runStartOf[p]] || 0) + 1
  }
  const sectionCollapsed = (p) => {
    const sp = runStartOf[p]
    return sp >= 0 && !expanded.has(visible[sp].seg.start)
  }
  const vetSlovo = (n) => (n === 1 ? 'věta' : n >= 2 && n <= 4 ? 'věty' : 'vět')

  // hlavička úseku (na začátku běhu). i = index prvního segmentu v celém poli.
  const renderSectionHeader = (seg, i, p) => {
    const key = seg.start
    const isOpen = expanded.has(key)
    const count = runLenFrom[p] || 1
    const to = formatTime(visible[p + count - 1].seg.end)
    const [fs, fe] = runBounds(segments, i) // hranice v celém poli (pro posun)
    const len = segments.length
    const startUp = fs > 0 && !(segments[fs - 1].section && runLenAt(segments, fs - 1) === 1)
    const startDown = fe > fs
    const endUp = fe > fs
    const endDown =
      fe < len - 1 && !(segments[fe + 1].section && runLenAt(segments, fe + 1) === 1)
    const isActive = currentIndex >= fs && currentIndex <= fe // právě přehrávaný úsek
    return (
      <div
        className={`section-header ${isOpen ? '' : 'collapsed'} ${
          isActive ? 'active' : ''
        }`}
      >
        <button
          className="section-toggle"
          onClick={() => toggleSection(key)}
          title={isOpen ? 'Sbalit úsek' : 'Rozbalit úsek'}
        >
          {isOpen ? '▾' : '▸'}
        </button>
        <span className="section-badge">Úsek</span>
        <input
          className="section-title"
          value={seg.section}
          placeholder="Název úseku…"
          onChange={(e) => setSectionTitle(i, e.target.value)}
        />
        <span className="section-summary">
          {count} {vetSlovo(count)} · {formatTime(seg.start)}–{to}
        </span>
        {!filtered && (
          <span className="section-moves">
            <span className="muted small">Začátek</span>
            <button
              className="small"
              disabled={!startUp}
              onClick={() => moveSectionBoundary(i, 'start', -1)}
              title="Úsek začne dřív (o segment výš)"
            >
              ↑
            </button>
            <button
              className="small"
              disabled={!startDown}
              onClick={() => moveSectionBoundary(i, 'start', +1)}
              title="Úsek začne později (o segment níž)"
            >
              ↓
            </button>
            <span className="muted small">Konec</span>
            <button
              className="small"
              disabled={!endUp}
              onClick={() => moveSectionBoundary(i, 'end', -1)}
              title="Úsek skončí dřív (o segment výš)"
            >
              ↑
            </button>
            <button
              className="small"
              disabled={!endDown}
              onClick={() => moveSectionBoundary(i, 'end', +1)}
              title="Úsek skončí později (o segment níž)"
            >
              ↓
            </button>
          </span>
        )}
        <button
          className="small danger"
          title="Zrušit úsek"
          onClick={() => removeSection(i)}
        >
          ×
        </button>
      </div>
    )
  }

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
          <label
            className="count-field"
            title="Kolik mluvčích je v nahrávce — zpřesní diarizaci. Projeví se při (znovu)spuštění přepisu."
          >
            <span className="muted small">Mluvčích</span>
            <input
              type="number"
              min="1"
              className="count-input"
              placeholder="auto"
              value={pocetMluvcich}
              onChange={(e) => {
                setPocetMluvcich(e.target.value)
                markDirty()
              }}
            />
          </label>
          <button
            onClick={() => setProfilesOpen(true)}
            title="Správa hlasových profilů (rozpoznávání mluvčích podle hlasu)"
          >
            Profily
          </button>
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
          <button
            className="primary"
            onClick={save}
            disabled={(!dirty && !queued) || saving}
          >
            {saving
              ? 'Ukládám…'
              : dirty
                ? 'Uložit'
                : queued
                  ? 'Čeká na spojení'
                  : 'Uloženo'}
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
          src={audioUrl}
          className="player"
          onTimeUpdate={onTimeUpdate}
        />
        {offlineSupported && (
          <div className="offline-audio-row">
            {offlineAudio ? (
              <>
                <span className="offline-chip">⬇︎ Dostupné offline</span>
                <button
                  className="small"
                  onClick={removeOffline}
                  disabled={audioBusy}
                >
                  Odebrat z offline
                </button>
              </>
            ) : (
              <button
                className="small"
                onClick={downloadOffline}
                disabled={audioBusy}
                title="Stáhne audio do zařízení pro korekturu i bez signálu"
              >
                {audioBusy ? 'Stahuji…' : 'Zpřístupnit offline'}
              </button>
            )}
          </div>
        )}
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
            onReassign={reassignSpeaker}
            onPlaySample={playSegment}
            navrhy={record.mluvci_navrhy || {}}
            embedKeys={record.mluvci_embed_keys || []}
            onSaveProfile={saveProfile}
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
              {visible.map(({ seg, i }, p) => (
                <Fragment key={i}>
                {runStartOf[p] === p && renderSectionHeader(seg, i, p)}
                {!sectionCollapsed(p) && (
                <div className="editor-row">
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
                      {(speakers.length > 0 || seg.speaker) && (
                        <select
                          className="speaker-select seg-speaker"
                          value={seg.speaker ?? ''}
                          title="Změnit mluvčího tohoto segmentu"
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => changeSpeaker(i, e.target.value)}
                        >
                          <option value="">(bez mluvčího)</option>
                          {speakers.map((sp) => (
                            <option key={sp} value={sp}>
                              {speakerName(sp)}
                            </option>
                          ))}
                          <option value="__novy__">+ nový mluvčí</option>
                        </select>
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
                        className="small"
                        title={
                          filtered
                            ? 'Slučování je dostupné bez filtru'
                            : 'Sloučit s následujícím blokem'
                        }
                        onClick={() => mergeWithNext(i)}
                        disabled={
                          filtered ||
                          i >= segments.length - 1 ||
                          seg.excluded ||
                          segments[i + 1]?.excluded
                        }
                      >
                        Sloučit ↓
                      </button>
                      <button
                        className="small"
                        title={
                          filtered
                            ? 'Úseky se zakládají bez filtru'
                            : seg.section
                              ? 'Rozdělit úsek zde (od tohoto segmentu nový úsek)'
                              : 'Začít zde nový pojmenovaný úsek'
                        }
                        onClick={() => startSection(i)}
                        disabled={filtered || seg.excluded}
                      >
                        + Úsek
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
                )}
                </Fragment>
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
      {profilesOpen && <VoiceProfiles onClose={() => setProfilesOpen(false)} />}
    </div>
  )
}
