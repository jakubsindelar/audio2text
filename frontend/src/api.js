async function request(url, options = {}) {
  const res = await fetch(url, options)
  if (res.status === 401) {
    // vypršelá / chybějící session → App přepne na přihlašovací obrazovku
    window.dispatchEvent(new Event('auth-required'))
    throw new Error('Přihlášení vyžadováno')
  }
  if (!res.ok) {
    let detail = res.statusText
    try {
      const body = await res.json()
      if (body.detail) detail = body.detail
    } catch {
      /* není JSON */
    }
    throw new Error(detail)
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
}
