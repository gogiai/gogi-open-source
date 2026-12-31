import { useState } from 'react'
import type { FormEvent } from 'react'
import { saveApiKeys } from './api'

const fieldClass = 'bg-bg-dark text-text border-2 border-border px-8 py-6 text-xs w-full'

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid gap-4 text-2xs text-text-muted">
      {label}
      {children}
    </label>
  )
}

export function ApiKeysModal({
  onClose,
  onSaved,
}: {
  onClose: () => void
  onSaved: () => void
}) {
  const [finnhub, setFinnhub] = useState('')
  const [tiingo, setTiingo] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!finnhub.trim() || !tiingo.trim()) {
      setError('Both keys are required.')
      return
    }
    setBusy(true)
    setError('')
    try {
      await saveApiKeys(finnhub.trim(), tiingo.trim())
      onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save keys')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center pointer-events-auto backdrop-blur-sm">
      <form
        className="w-[480px] bg-bg border-2 border-border shadow-pixel p-12 grid gap-8 rounded-lg"
        onSubmit={handleSubmit}
      >
        <div>
          <h2 className="text-lg m-0 text-text">Setup API Keys</h2>
          <p className="text-xs text-text-muted mt-2 m-0">
            The Research Worker requires these keys to start the Stock connections. 
            They will be saved securely to your <code>.env</code> file.
          </p>
        </div>

        <Field label="Finnhub API Key">
          <input
            className={fieldClass}
            type="password"
            placeholder="dbfj25..."
            value={finnhub}
            onChange={(e) => setFinnhub(e.target.value)}
            autoFocus
          />
        </Field>

        <Field label="Tiingo API Key">
          <input
            className={fieldClass}
            type="password"
            placeholder="76da54..."
            value={tiingo}
            onChange={(e) => setTiingo(e.target.value)}
          />
        </Field>

        {error && <p className="m-0 text-danger text-xs font-bold">{error}</p>}

        <div className="flex gap-4 justify-end mt-4">
          <button
            type="button"
            className="text-xs bg-btn-bg text-text border-2 border-border px-8 py-4 cursor-pointer"
            onClick={onClose}
          >
            Close
          </button>
          <button
            type="submit"
            disabled={busy}
            className="text-xs bg-accent text-white border-2 border-accent px-8 py-4 cursor-pointer disabled:opacity-40"
          >
            {busy ? 'Saving...' : 'Save & Start System'}
          </button>
        </div>
      </form>
    </div>
  )
}