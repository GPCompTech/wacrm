import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildConversationContext } from './context'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().in().order().limit() → { data, error }. */
function fakeDb(rows: unknown[]): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    in: () => chain,
    order: () => chain,
    limit: () => Promise.resolve({ data: rows, error: null }),
  }
  return chain as unknown as SupabaseClient
}

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('treats bot messages as assistant', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }])
  })

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'real' }])
  })

  it('shows images as a placeholder with their caption', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_type: 'image', content_text: 'is this yours?' },
        { sender_type: 'customer', content_type: 'image', content_text: null },
      ]),
      'conv-1',
    )
    expect(out).toEqual([
      { role: 'user', content: '[Image]' },
      { role: 'user', content: '[Image] is this yours?' },
    ])
  })
})

describe('buildConversationContext — taps and the broadcast', () => {
  it("keeps a customer's button tap label but not our own interactive messages", async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_type: 'interactive', content_text: 'Know more' },
        { sender_type: 'bot', content_type: 'interactive', content_text: 'Pick one' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'Know more' }])
  })

  it('places the broadcast by time', async () => {
    const broadcast = { role: 'assistant' as const, content: 'Notes are out!' }
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: 'Yes', created_at: '2026-12-15T06:00:00+00:00' },
        { sender_type: 'bot', content_text: 'Old answer', created_at: '2026-12-10T06:00:00+00:00' },
      ]),
      'conv-1',
      20,
      { at: '2026-12-15T05:00:00.000Z', message: broadcast },
    )
    expect(out).toEqual([
      { role: 'assistant', content: 'Old answer' },
      broadcast,
      { role: 'user', content: 'Yes' },
    ])
  })

  it('leaves the broadcast out when there is nothing else to reply to', async () => {
    const out = await buildConversationContext(fakeDb([]), 'conv-1', 20, {
      at: '2026-12-15T05:00:00.000Z',
      message: { role: 'assistant', content: 'Notes are out!' },
    })
    expect(out).toEqual([])
  })
})
