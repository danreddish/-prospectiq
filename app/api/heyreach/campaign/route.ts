import { NextRequest, NextResponse } from 'next/server'
import { requireHeyReachSender, userCampaigns } from '@/lib/heyreach-route'
import { heyReachKeyStatus, getHeyReachCampaign, lookupHeyReachCampaign, campaignProblem, type HeyReachCampaign } from '@/lib/heyreach'
import { campaignKey, listWorkspaces, MAIN_WORKSPACE_NAME, workspaceKey, type WorkspaceCampaign } from '@/lib/heyreach-workspaces'
import { HEYREACH_TEST_CAMPAIGN } from '@/lib/heyreach-shared'

export const dynamic = 'force-dynamic'

// v77: checks the HeyReach connection and the campaign leads will go into.
// v79: for admins and for users with a campaign assigned. Lists the campaigns
// this person can send into (any workspace for an admin; only their assigned
// ones otherwise) and checks the chosen one is running with a sender. Read
// only. Optional ?heyreach_campaign_id=&workspace_id= picks the campaign.

// The status changes when the campaign is started, so never cache this.
const NO_STORE = { headers: { 'Cache-Control': 'no-store' } }

/** v83: how long a client's own campaign lookup may take. */
const CLIENT_LOOKUP_MS = 6500

/**
 * The campaign to check. A campaign asked for by id is that campaign or
 * nothing: never a silent fallback to another one. With nothing asked for,
 * an admin starts on "ProspectIQ test" in the main workspace (never a
 * client's campaign); a client starts on their first running campaign.
 */
function pick(campaigns: WorkspaceCampaign[], wantedId: number | null, wantedWorkspace: string | null | undefined, admin: boolean): WorkspaceCampaign | null {
  if (wantedId) {
    return campaigns.find((c) => c.id === wantedId && (wantedWorkspace === undefined || c.workspaceId === wantedWorkspace)) || null
  }
  if (admin) return campaigns.find((c) => c.workspaceId === null && c.name.trim().toLowerCase() === HEYREACH_TEST_CAMPAIGN.toLowerCase()) || null
  return campaigns.find((c) => c.status === 'IN_PROGRESS' || c.status === 'ACTIVE') || campaigns.find((c) => c.status === 'FINISHED') || campaigns[0] || null
}

export async function GET(req: NextRequest) {
  const auth = await requireHeyReachSender()
  if (auth.response) return auth.response
  const say = (detail: string) => (auth.admin ? detail : 'Could not reach your LinkedIn campaign just now. Try again in a minute.')

  if (!process.env.HEYREACH_API_KEY && auth.admin) {
    return NextResponse.json({ keySet: false, campaigns: [], problem: 'HEYREACH_API_KEY is not set in Netlify yet. Add it, then redeploy so the functions pick it up.' }, NO_STORE)
  }

  const params = new URL(req.url).searchParams
  const wantedId = Number(params.get('heyreach_campaign_id')) || null
  const ws = params.get('workspace_id')
  const wantedWorkspace = ws === null ? undefined : ws === '' || ws === 'main' ? null : ws

  try {
    // v82: only a real refusal from HeyReach counts as a bad key; a slow
    // HeyReach carries on and is reported by the steps below.
    if (auth.admin && (await heyReachKeyStatus(undefined, 3000)) === 'rejected') {
      return NextResponse.json({ keySet: true, keyValid: false, campaigns: [], problem: 'HeyReach rejected the main API key.' }, NO_STORE)
    }
    // v82: clients' campaigns are read by ID inside userCampaigns. An admin
    // asking for one campaign by ID also reads it directly, alongside the
    // full list, so a slow list can't hide the campaign they picked.
    const direct: Promise<HeyReachCampaign | null> =
      auth.admin && wantedId && wantedWorkspace !== undefined
        ? (async () => lookupHeyReachCampaign(wantedId, 4500, await workspaceKey(wantedWorkspace)))().catch(() => null)
        : Promise.resolve(null)
    // v83: HeyReach's single-campaign lookup took 1 to 6 seconds on 1 Dec
    // 2026, so a client's check waits up to 6.5s (still inside Netlify's 10s).
    const [{ campaigns, errors, details }, directDetail] = await Promise.all([userCampaigns(auth.grants, CLIENT_LOOKUP_MS), direct])
    let chosen = pick(campaigns, wantedId, wantedWorkspace, auth.admin)
    if (!chosen && directDetail && wantedId && wantedWorkspace !== undefined) {
      const workspaceName =
        wantedWorkspace === null ? MAIN_WORKSPACE_NAME : (await listWorkspaces()).find((w) => w.id === wantedWorkspace)?.name || 'Workspace'
      chosen = { id: wantedId, name: directDetail.name || `Campaign ${wantedId}`, status: directDetail.status, workspaceId: wantedWorkspace, workspaceName }
      campaigns.push(chosen)
    }
    if (!chosen) {
      const listProblem = errors.length ? ` Could not list: ${errors.map((e) => `${e.workspaceName}: ${e.error}`).join('; ')}` : ''
      const problem = auth.admin
        ? wantedId
          ? `That campaign isn't available right now.${listProblem}`
          : `Choose the campaign to send into.${listProblem}`
        : say('No campaign found.')
      // v83: retryable tells the page HeyReach was slow or unreachable (not a
      // missing campaign), so it tries again by itself before showing this.
      return NextResponse.json({ keySet: true, keyValid: true, campaigns, campaign: null, problem, retryable: errors.length > 0 }, NO_STORE)
    }
    // GetById carries the sender accounts and the live status. v82: reuse
    // it when it was already read above.
    let detail: HeyReachCampaign | null = details?.get(campaignKey(chosen.id, chosen.workspaceId)) ?? null
    if (!detail && directDetail && chosen.id === wantedId && chosen.workspaceId === wantedWorkspace) detail = directDetail
    if (!detail) detail = await getHeyReachCampaign(chosen.id, 4000, await workspaceKey(chosen.workspaceId))
    const campaign = detail ? { ...detail, workspaceId: chosen.workspaceId, workspaceName: chosen.workspaceName } : null
    return NextResponse.json(
      {
        keySet: true,
        keyValid: true,
        campaigns,
        campaign,
        problem: campaignProblem(detail, chosen.name),
      },
      NO_STORE
    )
  } catch (err) {
    return NextResponse.json({ keySet: true, campaigns: [], problem: say(err instanceof Error ? err.message : 'HeyReach check failed'), retryable: true }, NO_STORE)
  }
}
