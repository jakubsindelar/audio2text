// Offline fronta neuložených korektur (IndexedDB, bez runtime závislosti).
// Klíč = id záznamu, hodnota = poslední snapshot. PUT je idempotentní
// (celý záznam, last-write-wins), takže stačí držet jen poslední stav.

const DB_NAME = 'audio2text-offline'
const STORE = 'outbox'

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function tx(mode, fn) {
  const db = await openDb()
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode)
      const store = t.objectStore(STORE)
      const result = fn(store)
      t.oncomplete = () => resolve(result?.__value)
      t.onerror = () => reject(t.error)
      t.onabort = () => reject(t.error)
    })
  } finally {
    db.close()
  }
}

// snapshot = { nazev, segmenty, mluvci, pocet_mluvcich }
export async function put(id, snapshot) {
  return tx('readwrite', (store) => {
    store.put({ id, snapshot, savedAt: Date.now() })
  })
}

export async function remove(id) {
  return tx('readwrite', (store) => {
    store.delete(id)
  })
}

export async function get(id) {
  return tx('readonly', (store) => {
    const box = { __value: undefined }
    store.get(id).onsuccess = (e) => {
      box.__value = e.target.result || null
    }
    return box
  })
}

export async function list() {
  return tx('readonly', (store) => {
    const box = { __value: [] }
    store.getAll().onsuccess = (e) => {
      box.__value = e.target.result || []
    }
    return box
  })
}

export async function count() {
  const all = await list()
  return all.length
}
