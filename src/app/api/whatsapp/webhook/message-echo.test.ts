import { beforeEach, describe, expect, it, vi } from 'vitest'

// Messages sent from the WhatsApp Business app on a coexistence number
// arrive as `smb_message_echoes`: `from` is our number, `to` the customer.

const h = vi.hoisted(() => ({
  runAutomationsForTrigger: vi.fn(),
  resumeAwaitingReply: vi.fn(),
  dispatchInboundToFlows: vi.fn(),
  dispatchInboundToAiReply: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  applyPendingMessageStatuses: vi.fn(),
  findExistingContact: vi.fn(),
  isSignedByAccountApp: vi.fn(),
  writes: [] as { table: string; op: string; row: Record<string, unknown> }[],
  rpc: [] as string[],
  callbacks: [] as (() => Promise<void> | void)[],
  upsertResult: [{ id: 'msg-1' }] as { id: string }[],
}))

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => h.callbacks.push(cb),
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, init }),
  },
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from(table: string) {
      let op = 'select'
      const result = () => {
        if (table === 'whatsapp_config') {
          return [{ id: 'cfg', account_id: 'acc-1', user_id: 'user-1', access_token: 'enc' }]
        }
        if (table === 'conversations') return [{ id: 'conv-1', status: 'open' }]
        if (table === 'messages' && op === 'upsert') return h.upsertResult
        return []
      }
      const write = (name: string) => (row: Record<string, unknown>) => {
        op = name
        h.writes.push({ table, op, row })
        return chain
      }
      const chain: Record<string, unknown> = {
        update: write('update'),
        upsert: write('upsert'),
        insert: write('insert'),
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
        single: () => Promise.resolve({ data: { id: 'contact-new' }, error: null }),
        then: (resolve: (r: unknown) => unknown) =>
          resolve({ data: result(), error: null }),
      }
      for (const m of ['select', 'eq', 'order', 'limit', 'is', 'in']) {
        chain[m] = () => chain
      }
      return chain
    },
    rpc: (name: string) => {
      h.rpc.push(name)
      return Promise.resolve({ data: null, error: null })
    },
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'token',
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}))
vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: h.findExistingContact,
  isUniqueViolation: () => false,
}))
vi.mock('@/lib/whatsapp/webhook-signature', () => ({
  verifyMetaWebhookSignature: () => ({ secret: 's', hasOtherApps: false }),
}))
vi.mock('@/lib/whatsapp/app-binding', () => ({
  isSignedByAccountApp: h.isSignedByAccountApp,
}))
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
  resumeAwaitingReply: h.resumeAwaitingReply,
}))
vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
}))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}))
vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyMessageStatus: vi.fn(),
  applyPendingMessageStatuses: h.applyPendingMessageStatuses,
}))

import { POST } from './route'

const ECHO = {
  from: '5521900000001',
  to: '+5521900000002',
  id: 'wamid.ECHO1',
  timestamp: '1700000000',
  type: 'text',
  text: { body: 'sent from the phone' },
}

async function deliver(echo: Record<string, unknown> = ECHO) {
  await POST(
    new Request('http://localhost/api/whatsapp/webhook', {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=stub' },
      body: JSON.stringify({
        entry: [
          {
            id: 'waba-1',
            changes: [
              {
                field: 'smb_message_echoes',
                value: {
                  messaging_product: 'whatsapp',
                  metadata: { phone_number_id: 'pn-1' },
                  message_echoes: [echo],
                },
              },
            ],
          },
        ],
      }),
    })
  )
  for (const cb of h.callbacks) await cb()
}

const written = (table: string) => h.writes.filter((w) => w.table === table)

describe('smb_message_echoes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.writes = []
    h.rpc = []
    h.callbacks = []
    h.upsertResult = [{ id: 'msg-1' }]
    h.findExistingContact.mockResolvedValue({ id: 'contact-1', phone: '5521900000002' })
    h.isSignedByAccountApp.mockResolvedValue(true)
  })

  it('stores the message as ours, under the recipient', async () => {
    await deliver()
    expect(h.findExistingContact.mock.calls[0][2]).toBe('5521900000002')
    expect(written('messages')[0].row).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'agent',
      content_type: 'text',
      content_text: 'sent from the phone',
      message_id: 'wamid.ECHO1',
      status: 'sent',
    })
    expect(written('conversations')[0].row).toMatchObject({
      last_message_text: 'sent from the phone',
    })
    expect(h.applyPendingMessageStatuses).toHaveBeenCalledTimes(1)
  })

  it('never triggers unread, automations, flows or the AI reply', async () => {
    await deliver()
    expect(h.rpc).toEqual([])
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
    expect(h.resumeAwaitingReply).not.toHaveBeenCalled()
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.dispatchInboundToAiReply).not.toHaveBeenCalled()
  })

  it('pauses an active flow, like a reply sent from the inbox', async () => {
    await deliver()
    expect(written('flow_runs')[0].row).toMatchObject({ status: 'paused_by_agent' })
  })

  it('ignores a replayed delivery', async () => {
    h.upsertResult = []
    await deliver()
    expect(written('conversations')).toEqual([])
    expect(written('flow_runs')).toEqual([])
  })

  it.each(['edit', 'revoke', 'reaction'])('skips a %s echo', async (type) => {
    await deliver({ ...ECHO, type })
    expect(h.writes).toEqual([])
  })

  it('drops an echo signed by an app that is not the account\'s', async () => {
    h.isSignedByAccountApp.mockResolvedValue(false)
    await deliver()
    expect(h.writes).toEqual([])
  })
})
