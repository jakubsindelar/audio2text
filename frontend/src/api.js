async function request(url, options = {}) {
  let res
  try {
    res = await fetch(url, options)
  } catch (e) {
    // síť selhala (offline, DNS, přerušené spojení) — odliš od HTTP chyb,
    // aby fronta věděla, že má retryovat, a UI hlásilo „offline", ne „chyba"
    const err = new Error('Offline — bez spojení se serverem')
    err.offline = true
    throw err
  }
  if (res.status === 401) {
    // vypršelá / chybějící session → App přepne na přihlašovací obrazovku
    window.dispatchEvent(new Event('auth-required'))
    const err = new Error('Přihlášení vyžadováno')
    err.status = 401
    throw err
  }
  if (!res.ok) {
    let detail = res.statusText
    try {
      const body = await res.json()
      if (body.detail) detail = body.detail
    } catch {
      /* není JSON */
    }
    const err = new Error(detail)
    err.status = res.status
    throw err
  }
  if (res.status === 204) return null
  return res.json()
}

export const api = {
  listRecords: () => request('/api/records'),
  getRecord: (id) => request(`/api/records/${id}`),
  uploadRecord: (file) => {
    const form = new FormData()
    form.append('file', file)
    return request('/api/records', { method: 'POST', body: form })
  },
  updateRecord: (id, payload) =>
    request(`/api/records/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  deleteRecord: (id) => request(`/api/records/${id}`, { method: 'DELETE' }),
  retranscribe: (id) => request(`/api/records/${id}/transcribe`, { method: 'POST' }),
  cancelRecord: (id) => request(`/api/records/${id}/cancel`, { method: 'POST' }),
  // V3b: hlasové profily
  listVoiceProfiles: () => request('/api/voice-profiles'),
  createProfileFromRecord: (body) =>
    request('/api/voice-profiles/from-record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  createProfileFromSample: (jmeno, file) => {
    const form = new FormData()
    form.append('jmeno', jmeno)
    form.append('file', file)
    return request('/api/voice-profiles/from-sample', { method: 'POST', body: form })
  },
  deleteVoiceProfile: (id) =>
    request(`/api/voice-profiles/${id}`, { method: 'DELETE' }),
}
