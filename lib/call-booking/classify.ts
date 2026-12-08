// v86: reading a LinkedIn reply, and drafting the answer when the lead has
// agreed to a call. Server only (Claude). Both calls use a forced tool, so
// the answer always comes back in the fields we need.

import type Anthropic from '@anthropic-ai/sdk'
import { getAnthropic, removeDashes, voiceBlock } from '@/lib/ai-engine'
import type { ReplyIntent, ReplyReading, ThreadMessage } from './types'

const MODEL = 'claude-haiku-4-5-20251001'

const INTENTS: ReplyIntent[] = [
  'agreed_to_call',
  'proposed_time',
  'picked_offered_time',
  'interested_not_call',
  'question',
  'not_now',
  'not_interested',
  'out_of_office',
  'other',
]

const READ_TOOL = 'record_reading'
const WRITE_TOOL = 'write_reply'

function threadText(thread: ThreadMessage[], senderName: string, leadName: string): string {
  return thread
    .slice(-10)
    .map((m) => `[${m.from === 'us' ? senderName : leadName}${m.at ? `, ${m.at.slice(0, 16).replace('T', ' ')}` : ''}]: ${m.body.slice(0, 1500)}`)
    .join('\n')
}

function toolInput(response: Anthropic.Message, name: string): Record<string, unknown> {
  const block = response.content.find((b) => b.type === 'tool_use' && b.name === name)
  if (!block || block.type !== 'tool_use' || !block.input || typeof block.input !== 'object') {
    throw new Error(`The AI did not return ${name}`)
  }
  return block.input as Record<string, unknown>
}

function log(label: string, startedAt: number, response: Anthropic.Message) {
  console.log(`[CallBooking] Claude ${label}: ${Date.now() - startedAt}ms, ${response.usage.input_tokens} in, ${response.usage.output_tokens} out`)
}

const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/
const LOCAL_DAY = /^\d{4}-\d{2}-\d{2}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * What the lead's latest reply means. today is the adviser's local date and
 * time in words; offered lists the times already offered in this
 * conversation, numbered from 1.
 */
export async function readReply(input: {
  senderName: string
  leadName: string
  thread: ThreadMessage[]
  reply: string
  today: string
  timezone: string
  offered: { label: string; local: string }[]
  timeoutMs?: number
}): Promise<ReplyReading> {
  const offeredBlock = input.offered.length
    ? `\n\nTIMES ALREADY OFFERED TO THEM IN THIS CONVERSATION:\n${input.offered.map((o, i) => `${i + 1}: ${o.label} (${o.local})`).join('\n')}`
    : ''
  const startedAt = Date.now()
  const response = await getAnthropic().messages.create(
    {
      model: MODEL,
      max_tokens: 400,
      temperature: 0,
      tools: [
        {
          name: READ_TOOL,
          description: 'Record what the lead\'s latest reply means.',
          input_schema: {
            type: 'object',
            properties: {
              intent: { type: 'string', enum: INTENTS },
              confidence: { type: 'number', description: '0 to 1: how sure you are of the intent.' },
              summary: { type: 'string', description: 'One short line, under 15 words, on what they said.' },
              proposed_local: { type: ['string', 'null'], description: 'A specific start time they asked for, as YYYY-MM-DDTHH:mm in the adviser\'s time zone. Null unless they gave a clock time or picked an offered time.' },
              proposed_day_local: { type: ['string', 'null'], description: 'A day they asked for without a clock time, as YYYY-MM-DD. Null otherwise.' },
              proposed_part: { type: ['string', 'null'], enum: ['morning', 'afternoon', null], description: 'Morning or afternoon, if they said.' },
              picked_slot: { type: ['integer', 'null'], description: 'The number of the offered time they chose, if they chose one.' },
              email: { type: ['string', 'null'], description: 'An email address they wrote in the reply, exactly as written.' },
            },
            required: ['intent', 'confidence', 'summary', 'proposed_local', 'proposed_day_local', 'proposed_part', 'picked_slot', 'email'],
          },
        },
      ],
      tool_choice: { type: 'tool', name: READ_TOOL },
      system: `You read LinkedIn replies for ${input.senderName}, a UK financial services professional doing LinkedIn outreach. Decide what the lead's latest reply means, mainly whether they have agreed to a call. Record it with the ${READ_TOOL} tool.

Now: ${input.today} (${input.timezone}). Work out dates like "Thursday" or "next week" from this.

INTENTS
- agreed_to_call: a clear yes to a call, chat, Zoom, Teams, meeting or coffee, with no specific clock time. "Yes happy to chat", "Sure, when suits?", "Send me some times", "Go on then". If they agree but only from a later date ("happy to talk in January"), still agreed_to_call, with that date in proposed_day_local.
- proposed_time: agrees and names a day or a time. "Thursday at 2 works", "How about Tuesday morning?", "I'm free after 4 tomorrow". Put a clock time in proposed_local; a day without a clock time in proposed_day_local, with proposed_part if they said morning or afternoon.
- picked_offered_time: chooses one of the times already offered. Set picked_slot to its number and proposed_local to its time.
- interested_not_call: positive, but has not agreed to a call: "send me some info", "tell me more", "sounds interesting".
- question: asks something without agreeing to a call yet.
- not_now: maybe later, busy at the moment, try again in a few months.
- not_interested: no, not for me, already have an adviser, please stop.
- out_of_office: an automatic reply.
- other: anything else, including a thank you or an emoji with no yes.

Be strict. Only a real yes counts as agreed_to_call. Politeness, interest or a question is not a yes. If they mention another person (a partner, a PA), it is still their answer. If the reply is ambiguous, pick the safer non-call intent and give a low confidence.${offeredBlock}`,
      messages: [
        {
          role: 'user',
          content: `CONVERSATION SO FAR (oldest first):\n${threadText(input.thread, input.senderName, input.leadName)}\n\nTHE LATEST REPLY FROM ${input.leadName.toUpperCase()}:\n"""\n${input.reply.slice(0, 3000)}\n"""\n\nRecord what this latest reply means with the ${READ_TOOL} tool.`,
        },
      ],
    },
    { maxRetries: 0, timeout: Math.max(1500, input.timeoutMs ?? 6000) }
  )
  log('read reply', startedAt, response)
  const raw = toolInput(response, READ_TOOL)
  const intent = INTENTS.includes(raw.intent as ReplyIntent) ? (raw.intent as ReplyIntent) : 'other'
  const confidence = typeof raw.confidence === 'number' ? Math.max(0, Math.min(1, raw.confidence)) : 0.5
  const local = typeof raw.proposed_local === 'string' && LOCAL_TIME.test(raw.proposed_local.trim()) ? raw.proposed_local.trim() : null
  const day = typeof raw.proposed_day_local === 'string' && LOCAL_DAY.test(raw.proposed_day_local.trim()) ? raw.proposed_day_local.trim() : null
  const picked = Number(raw.picked_slot)
  const email = typeof raw.email === 'string' && EMAIL.test(raw.email.trim()) ? raw.email.trim() : null
  return {
    intent,
    confidence,
    summary: typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 200) : '',
    proposed_local: local,
    proposed_day_local: day,
    proposed_part: raw.proposed_part === 'morning' || raw.proposed_part === 'afternoon' ? raw.proposed_part : null,
    picked_slot: Number.isInteger(picked) && picked >= 1 && picked <= input.offered.length ? picked : null,
    email,
  }
}

/** What the reply should do. Times are already written out in the adviser's time zone. */
export type ReplyPlan =
  | { kind: 'link'; link: string }
  | { kind: 'offer'; times: string[]; askEmail: boolean }
  | { kind: 'taken'; asked: string; times: string[]; askEmail: boolean }
  | { kind: 'confirm'; time: string; inviteEmail: string | null; meet: boolean }
  | { kind: 'ask_time' }

function planBrief(plan: ReplyPlan): string {
  switch (plan.kind) {
    case 'link':
      return `Thank them briefly and ask them to pick whatever time suits using this booking link. Include the link exactly as written, once, on its own: ${plan.link}`
    case 'offer':
      return `Offer these two times and ask which suits, or if neither works to suggest another:\n1) ${plan.times[0]}${plan.times[1] ? `\n2) ${plan.times[1]}` : ''}${plan.askEmail ? '\nAlso ask for the best email address to send the invite to.' : ''}`
    case 'taken':
      return `They asked for ${plan.asked}, but that time is already taken. Say so in a few words, without explaining why, and offer these instead:\n1) ${plan.times[0]}${plan.times[1] ? `\n2) ${plan.times[1]}` : ''}${plan.askEmail ? '\nAlso ask for the best email address to send the invite to.' : ''}`
    case 'confirm':
      return plan.inviteEmail
        ? `Confirm the call is booked for ${plan.time}, and say an invite${plan.meet ? ' with a video link' : ''} is on its way to ${plan.inviteEmail}.`
        : `Confirm the call is booked for ${plan.time}, and ask for the best email address to send the invite to.`
    case 'ask_time':
      return 'Thank them briefly and ask what day and time suits them best this week or next.'
  }
}

/**
 * The adviser's answer to a yes. Short, in their voice, doing only what the
 * plan says. The adviser sees and can edit it before anything is sent.
 */
export async function draftReply(input: {
  senderName: string
  leadFirstName: string | null
  leadName: string
  thread: ThreadMessage[]
  reply: string
  plan: ReplyPlan
  voiceSample: string | null
  timeoutMs?: number
}): Promise<string> {
  const startedAt = Date.now()
  const response = await getAnthropic().messages.create(
    {
      model: MODEL,
      max_tokens: 300,
      temperature: 0.4,
      tools: [
        {
          name: WRITE_TOOL,
          description: 'The LinkedIn message to send.',
          input_schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
        },
      ],
      tool_choice: { type: 'tool', name: WRITE_TOOL },
      system: `Write ${input.senderName}'s next LinkedIn message to ${input.leadName}, who has just replied. Return it with the ${WRITE_TOOL} tool.

WHAT THIS MESSAGE MUST DO:
${planBrief(input.plan)}

If their reply also asked a simple question, you may answer it in a few words only if the answer is in the conversation; otherwise say ${input.senderName.split(' ')[0]} can cover it on the call.${voiceBlock(input.voiceSample)}

RULES:
- Short: one to three short sentences, plus the times or link.
- Warm and plain. Equal footing. No sales language, no flattery, no "I hope this finds you well", no "following up".
- Do not repeat their message back to them.
- Use their first name at most once, only if it reads naturally${input.leadFirstName ? ` (it is ${input.leadFirstName})` : ''}.
- No financial advice, no promises, no guarantees, no figures or results.
- Never mention AI, automation or a system.
- British English. No dashes between words or clauses: no em dashes, no en dashes, no " - ". Use commas or full stops.
- No words in capitals for emphasis. No emojis unless the sender's own messages use them.
- Times and links exactly as given. Never add a time, date or link that is not in the brief.`,
      messages: [
        {
          role: 'user',
          content: `CONVERSATION SO FAR (oldest first):\n${threadText(input.thread, input.senderName, input.leadName)}\n\nTHEIR LATEST REPLY:\n"""\n${input.reply.slice(0, 3000)}\n"""\n\nWrite the message with the ${WRITE_TOOL} tool.`,
        },
      ],
    },
    { maxRetries: 0, timeout: Math.max(1500, input.timeoutMs ?? 6000) }
  )
  log(`draft (${input.plan.kind})`, startedAt, response)
  let message = removeDashes(String(toolInput(response, WRITE_TOOL).message || '')).trim()
  if (!message) throw new Error('The AI returned an empty draft')
  // The link is the point of the message. Make sure it survived intact.
  if (input.plan.kind === 'link' && !message.includes(input.plan.link)) message = `${message}\n\n${input.plan.link}`
  return message.slice(0, 1900)
}

/** A plain answer with no AI, used when the AI can't be reached. */
export function fallbackDraft(plan: ReplyPlan, firstName: string | null): string {
  const hi = firstName ? `Thanks ${firstName}. ` : 'Thanks. '
  switch (plan.kind) {
    case 'link':
      return `${hi}Pick whatever time suits you here:\n\n${plan.link}`
    case 'offer':
    case 'taken':
      return `${hi}${plan.kind === 'taken' ? 'That time has gone, I\'m afraid. ' : ''}Would either of these suit?\n\n${plan.times.join('\n')}${plan.askEmail ? '\n\nWhat\'s the best email for the invite?' : ''}`
    case 'confirm':
      return plan.inviteEmail ? `${hi}You're booked in for ${plan.time}. The invite is on its way to ${plan.inviteEmail}.` : `${hi}You're booked in for ${plan.time}. What's the best email for the invite?`
    case 'ask_time':
      return `${hi}What day and time suits you best this week or next?`
  }
}
