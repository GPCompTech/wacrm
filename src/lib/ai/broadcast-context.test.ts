import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadRecentBroadcast } from './broadcast-context'

function fakeDb(recipients: unknown[], templates: unknown[]): SupabaseClient {
  return {
    from: (table: string) => {
      if (table === 'broadcast_recipients') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          gte: () => chain,
          order: () => chain,
          limit: () => Promise.resolve({ data: recipients, error: null }),
        }
        return chain
      }
      // message_templates: .select().eq().eq() → rows
      const result = Promise.resolve({ data: templates, error: null })
      const chain = { select: () => chain, eq: () => Object.assign(result, { eq: () => result }) }
      return chain
    },
  } as unknown as SupabaseClient
}

const RECIPIENT = {
  sent_at: '2026-12-15T05:00:00Z',
  template_params: ['Asha'],
  broadcast: {
    account_id: 'acct',
    template_name: 'class10_notes',
    template_language: 'en',
    ai_business_id: 'biz-cbse',
  },
}

describe('loadRecentBroadcast', () => {
  it('renders the text the contact received and names the business', async () => {
    const db = fakeDb(
      [RECIPIENT],
      [{ id: 't1', user_id: 'u1', name: 'class10_notes', language: 'en', body_text: 'Hi {{1}}, Class 10 notes are out!' }],
    )
    expect(await loadRecentBroadcast(db, 'acct', 'contact')).toEqual({
      sentAt: '2026-12-15T05:00:00Z',
      text: 'Hi Asha, Class 10 notes are out!',
      businessId: 'biz-cbse',
    })
  })

  it('still gives the business without a local template copy', async () => {
    const out = await loadRecentBroadcast(fakeDb([RECIPIENT], []), 'acct', 'contact')
    expect(out).toMatchObject({ text: null, businessId: 'biz-cbse' })
  })

  it('returns null when there is no recent broadcast', async () => {
    expect(await loadRecentBroadcast(fakeDb([], []), 'acct', 'contact')).toBeNull()
  })

  it('never throws', async () => {
    const db = { from: () => { throw new Error('down') } } as unknown as SupabaseClient
    const spy = console.error
    console.error = () => {}
    expect(await loadRecentBroadcast(db, 'acct', 'contact')).toBeNull()
    console.error = spy
  })
})
