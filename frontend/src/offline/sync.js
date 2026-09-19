// Synchronizace offline fronty se serverem.
// Přehraje čekající snapshoty přes idempotentní PUT (last-write-wins).
// iOS Safari nemá Background Sync → flush běží jen když je appka v popředí:
// při startu, návratu do popředí, `online` eventu a periodicky (dokud fronta není prázdná).

import { api } from '../api.js'
import * as outbox from './outbox.js'

const state = {
  online: typeof navigator !== 'undefined' ? navigator.onLine : true,
  pending: 0,
  flushing: false,
  lastError: null,
}

const listeners = new Set()

function notify() {
  // nová reference při každé změně, jinak React (setState) re-render přeskočí
  const snap = { ...state }
  for (const cb of listeners) cb(snap)
}

export function subscribe(cb) {
  listeners.add(cb)
  cb({ ...state })
  return () => listeners.delete(cb)
}

export function getState() {
  return state
}

async function refreshPending() {
  state.pending = await outbox.count()
  notify()
}

// Zařadí korekturu do fronty (voláno při offline selhání saveu).
export async function enqueue(id, snapshot) {
  await outbox.put(id, snapshot)
  await refreshPending()
  flush() // pokud jsme online, hned zkusí odeslat
}

let flushing = false

export async function flush() {
  if (flushing) return
  if (!state.online) return
  flushing = true
  state.flushing = true
  notify()

  const flushedIds = []
  try {
    const entries = await outbox.list()
    for (const entry of entries) {
      try {
        await api.updateRecord(entry.id, entry.snapshot)
        await outbox.remove(entry.id)
        flushedIds.push(entry.id)
        state.lastError = null
      } catch (e) {
        if (e.offline) {
          // spojení padlo uprostřed → zbytek necháme na příště
          break
        }
        if (e.status === 404) {
          // záznam na serveru neexistuje → zahodit, jinak by fronta zasekla
          await outbox.remove(entry.id)
          continue
        }
        // jiná chyba (401 po vypršení session, 5xx) → ponechat a zkusit později
        state.lastError = e.message
        break
      }
    }
  } finally {
    flushing = false
    state.flushing = false
    await refreshPending()
  }

  if (flushedIds.length) {
    window.dispatchEvent(
      new CustomEvent('outbox-flushed', { detail: { ids: flushedIds } }),
    )
  }
}

// ---- spouštěče ----

let started = false
export function startSync() {
  if (started || typeof window === 'undefined') return
  started = true

  const goOnline = () => {
    state.online = true
    notify()
    flush()
  }
  const goOffline = () => {
    state.online = false
    notify()
  }
  window.addEventListener('online', goOnline)
  window.addEventListener('offline', goOffline)

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') flush()
  })

  // periodicky, dokud fronta není prázdná (kryje iOS bez Background Sync)
  setInterval(() => {
    if (state.pending > 0) flush()
  }, 20000)

  refreshPending().then(flush)
}
