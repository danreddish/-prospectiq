'use client'

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import type { LateCheckResult, LateOutcome, LateSetting } from '@/lib/late-accepters'

// v87: admin section on /dashboard/heyreach. People who accept after their
// sequence has ended get no messages from HeyReach. This shows who they are
// and, where Dan switches it on, moves them into a messages-only campaign.

interface Campaign {
  id: number
  name: string
  status: string
  workspaceId: string | null
  workspaceName: string
}

const OUTCOMES: Record<LateOutcome, { label: string; className: string }> = {
  moved: { label: 'Moved', className: 'text-green-400' },
  would_move: { label: 'Would be moved', className: 'text-green-400' },
  already_there: { label: 'Already moved', className: 'text-brand-beige' },
  needs_you: { label: 'Needs you', className: 'text-amber-400' },
  later: { label: 'Next check', className: 'text-brand-beige' },
}

async function call(init?: RequestInit) {
  const res = await fetch('/api/heyreach/late-accepters', { cache: 'no-store', ...init })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error || 'Something went wrong')
  return json
}

const post = (body: unknown) => call({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const key = (c: Campaign) => `${c.workspaceId || 'main'}:${c.id}`

function when(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function Result({ result }: { result: LateCheckResult }) {
  return (
    <div className="mt-3 text-xs">
      <p className="text-brand-cream">
        {result.people.length === 0 ? 'Nobody has accepted late.' : `${result.people.length} accepted after their sequence ended.`}{' '}
        {result.waiting > 0 && `${result.waiting}${result.people.length ? ' more' : ''} could still accept late.`}
        <span className="text-brand-beige"> Checked {when(result.checkedAt)}.</span>
      </p>
      {result.problem && <p className="text-red-400 mt-1">{result.problem}</p>}
      {result.people.length > 0 && (
        <ul className="mt-2 space-y-1">
          {result.people.map((p, i) => (
            <li key={`${p.profileUrl || p.name}-${i}`}>
              {p.profileUrl ? (
                <a href={p.profileUrl} target="_blank" rel="noopener noreferrer" className="text-brand-cream hover:text-brand-rose-gold">
                  {p.name}
                </a>
              ) : (
                <span className="text-brand-cream">{p.name}</span>
              )}
              <span className={`ml-2 ${OUTCOMES[p.outcome].className}`}>{OUTCOMES[p.outcome].label}</span>
              {p.detail && <span className="text-brand-beige ml-2">{p.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export default function LateAccepters() {
  const [ready, setReady] = useState(true)
  const [settings, setSettings] = useState<LateSetting[]>([])
  const [campaigns, setCampaigns] = useState<Campaign[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [mainKey, setMainKey] = useState('')
  const [lateId, setLateId] = useState('')
  const [preview, setPreview] = useState<LateCheckResult | null>(null)

  const load = useCallback(async () => {
    try {
      const json = await call()
      setReady(json.ready !== false)
      setSettings(json.settings || [])
      setCampaigns(json.campaigns || [])
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const main = campaigns.find((c) => key(c) === mainKey) || null
  const lateChoices = main ? campaigns.filter((c) => c.workspaceId === main.workspaceId && c.id !== main.id) : []
  const late = lateChoices.find((c) => String(c.id) === lateId) || null

  function chooseMain(k: string) {
    setMainKey(k)
    setPreview(null)
    const c = campaigns.find((x) => key(x) === k)
    const saved = c && settings.find((s) => s.heyreach_campaign_id === c.id)
    const guess = c && campaigns.find((x) => x.workspaceId === c.workspaceId && x.id !== c.id && /late/i.test(x.name))
    setLateId(saved ? String(saved.late_campaign_id) : guess ? String(guess.id) : '')
  }

  async function act(name: string, work: () => Promise<void>) {
    setBusy(name)
    try {
      await work()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Something went wrong')
    } finally {
      setBusy('')
    }
  }

  const choice = () => ({ heyreach_campaign_id: main!.id, late_campaign_id: late!.id, workspace_id: main!.workspaceId })

  const check = () =>
    act('check', async () => {
      setPreview(null)
      setPreview((await post({ action: 'check', ...choice() })).result)
    })

  const turnOn = () => {
    if (
      !window.confirm(
        `Switch on for "${main!.name}"?\n\nEvery hour on weekdays, anyone who accepts after their sequence has ended is moved into "${late!.name}". They're then sent their approved messages from the same LinkedIn account, without you approving each one again.`
      )
    )
      return
    act('on', async () => {
      await post({ action: 'on', ...choice() })
      toast.success('Switched on')
      setPreview(null)
      await load()
    })
  }

  const turnOff = (s: LateSetting) =>
    act(`off-${s.heyreach_campaign_id}`, async () => {
      await post({ action: 'off', heyreach_campaign_id: s.heyreach_campaign_id })
      toast.success('Switched off. Anyone already moved still gets their messages.')
      await load()
    })

  const runNow = (s: LateSetting) =>
    act(`run-${s.heyreach_campaign_id}`, async () => {
      await post({ action: 'run', heyreach_campaign_id: s.heyreach_campaign_id })
      await load()
    })

  const alreadyOn = !!main && !!late && settings.some((s) => s.enabled && s.heyreach_campaign_id === main.id && s.late_campaign_id === late.id)

  return (
    <section className="border border-brand-charcoal rounded-lg p-5">
      <h2 className="text-brand-cream font-semibold">7. Late accepters</h2>
      <p className="text-brand-beige text-sm mt-1">
        HeyReach never messages someone who accepts after their sequence has ended. Switch this on for a campaign and ProspectIQ checks every hour on weekdays, then moves those people into a messages-only campaign with the messages you already approved. Anyone who already has messages with the client is left alone.
      </p>

      {loading && <p className="text-brand-beige text-sm mt-3">Loading...</p>}
      {error && <p className="text-red-400 text-sm mt-3">{error}</p>}

      {!loading && !error && (
        <>
          {!ready && (
            <p className="text-amber-400 text-sm mt-3">You can check who would be moved now. To switch it on, run migration 014 in Supabase first.</p>
          )}
          <div className="flex flex-wrap items-end gap-3 mt-4">
            <label className="text-brand-beige text-xs flex flex-col gap-1 max-w-full">
              Campaign to watch
              <select value={mainKey} onChange={(e) => chooseMain(e.target.value)} className="text-sm py-2 px-3 w-full sm:w-72 max-w-full">
                <option value="">Choose a campaign</option>
                {campaigns.map((c) => (
                  <option key={key(c)} value={key(c)}>
                    {c.workspaceName} · {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-brand-beige text-xs flex flex-col gap-1 max-w-full">
              Move late accepters into
              <select
                value={lateId}
                onChange={(e) => {
                  setLateId(e.target.value)
                  setPreview(null)
                }}
                disabled={!main}
                className="text-sm py-2 px-3 w-full sm:w-72 max-w-full"
              >
                <option value="">{main && lateChoices.length === 0 ? 'No other campaign in this workspace' : 'Choose a messages-only campaign'}</option>
                {lateChoices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <button onClick={check} disabled={!main || !late || !!busy} className="btn-secondary text-sm px-4 py-2">
              {busy === 'check' ? 'Checking...' : 'Check now (moves nobody)'}
            </button>
            <button onClick={turnOn} disabled={!main || !late || !ready || alreadyOn || !!busy} className="btn-primary text-sm px-4 py-2">
              {busy === 'on' ? 'Saving...' : alreadyOn ? 'On' : 'Switch on'}
            </button>
          </div>
          {preview && <Result result={preview} />}

          {settings.length > 0 && (
            <div className="mt-4 divide-y divide-brand-charcoal border border-brand-charcoal rounded-lg">
              {settings.map((s) => (
                <div key={s.heyreach_campaign_id} className="p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-brand-cream">{s.campaign_name || `Campaign ${s.heyreach_campaign_id}`}</p>
                      <p className="text-brand-beige text-xs">
                        {s.enabled ? 'On' : 'Off'} · into {s.late_campaign_name || `campaign ${s.late_campaign_id}`}
                      </p>
                    </div>
                    {s.enabled && (
                      <div className="flex items-center gap-2">
                        <button onClick={() => runNow(s)} disabled={!!busy} className="btn-secondary text-xs px-3 py-1.5">
                          {busy === `run-${s.heyreach_campaign_id}` ? 'Checking...' : 'Check and move now'}
                        </button>
                        <button onClick={() => turnOff(s)} disabled={!!busy} className="btn-secondary text-xs px-3 py-1.5">
                          Switch off
                        </button>
                      </div>
                    )}
                  </div>
                  {s.enabled && (s.last_result ? <Result result={s.last_result} /> : <p className="text-brand-beige text-xs mt-2">Not checked yet. The hourly check runs on the live site only.</p>)}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}
