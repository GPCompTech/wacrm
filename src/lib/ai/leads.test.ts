import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { extractLead, parseLeadCheck, saveLeadDeal } from './leads'

describe('extractLead', () => {
  it('strips the marker and reads the lead', () => {
    const raw =
      'Great, we can build that!\n[[LEAD: {"title": "E-commerce website", "value": 5000, "summary": "Online store; Rs 5k; 1 week"}]]'
    expect(extractLead(raw)).toEqual({
      text: 'Great, we can build that!',
      lead: { title: 'E-commerce website', value: 5000, summary: 'Online store; Rs 5k; 1 week' },
    })
  })

  it('reads a value written as text', () => {
    const { lead } = extractLead('[[LEAD: {"title": "Class 10 bundle", "value": "Rs 499"}]]')
    expect(lead).toEqual({ title: 'Class 10 bundle', value: 499, summary: '' })
  })

  it('removes a malformed marker without inventing a lead', () => {
    expect(extractLead('Sure!\n[[LEAD: not json]]')).toEqual({ text: 'Sure!', lead: null })
  })

  it('leaves ordinary replies alone', () => {
    expect(extractLead('Hello! How can I help?')).toEqual({
      text: 'Hello! How can I help?',
      lead: null,
    })
  })
})

function fakeDb(
  existing: { id: string; value: number }[],
  opts: { profileId?: string | null; rejectAssignee?: boolean } = {},
) {
  const calls = {
    inserted: null as Record<string, unknown> | null,
    updated: null as Record<string, unknown> | null,
    inserts: [] as Record<string, unknown>[],
  }
  const profileId = 'profileId' in opts ? opts.profileId : 'profile-of-agent'
  const db = {
    from: (table: string) => {
      if (table === 'profiles') {
        const p = {
          select: () => p,
          eq: () => p,
          maybeSingle: () => Promise.resolve({ data: profileId ? { id: profileId } : null, error: null }),
        }
        return p
      }
      if (table === 'accounts') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: { default_currency: 'INR' }, error: null }),
            }),
          }),
        }
      }
      const chain = {
        select: () => chain,
        eq: () => chain,
        limit: () => Promise.resolve({ data: existing, error: null }),
        insert: (row: Record<string, unknown>) => {
          calls.inserts.push(row)
          if (opts.rejectAssignee && row.assigned_to) {
            return Promise.resolve({ error: { code: '23503', message: 'fk' } })
          }
          calls.inserted = row
          return Promise.resolve({ error: null })
        },
        update: (row: Record<string, unknown>) => {
          calls.updated = row
          return { eq: () => Promise.resolve({ error: null }) }
        },
      }
      return chain
    },
  }
  return { db: db as unknown as SupabaseClient, calls }
}

const ARGS = {
  accountId: 'acct',
  userId: 'owner',
  conversationId: 'conv',
  contactId: 'contact',
  pipelineId: 'pipe',
  stageId: 'stage',
  lead: { title: 'E-commerce website', value: 5000, summary: 'Rs 5k, 1 week' },
  businessName: 'GPCompTech',
  assignTo: 'agent',
}

describe('saveLeadDeal', () => {
  it('creates a deal linked to the chat', async () => {
    const { db, calls } = fakeDb([])
    expect(await saveLeadDeal(db, ARGS)).toBe('created')
    expect(calls.inserted).toMatchObject({
      account_id: 'acct',
      pipeline_id: 'pipe',
      stage_id: 'stage',
      contact_id: 'contact',
      conversation_id: 'conv',
      title: 'GPCompTech: E-commerce website',
      value: 5000,
      currency: 'INR',
      status: 'open',
      assigned_to: 'profile-of-agent',
    })
  })

  it('leaves the deal unassigned when the hand-off user has no profile', async () => {
    const { db, calls } = fakeDb([], { profileId: null })
    expect(await saveLeadDeal(db, ARGS)).toBe('created')
    expect(calls.inserted).toMatchObject({ assigned_to: null })
  })

  it('retries unassigned when the assignee is rejected', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { db, calls } = fakeDb([], { rejectAssignee: true })
    expect(await saveLeadDeal(db, ARGS)).toBe('created')
    expect(calls.inserts).toHaveLength(2)
    expect(calls.inserted).toMatchObject({ assigned_to: null, title: 'GPCompTech: E-commerce website' })
  })

  it('does not create a second deal for the same chat', async () => {
    const { db, calls } = fakeDb([{ id: 'd1', value: 3000 }])
    expect(await saveLeadDeal(db, ARGS)).toBe('exists')
    expect(calls.inserted).toBeNull()
    expect(calls.updated).toBeNull()
  })

  it('fills in the value of an open deal that had none', async () => {
    const { db, calls } = fakeDb([{ id: 'd1', value: 0 }])
    expect(await saveLeadDeal(db, ARGS)).toBe('updated')
    expect(calls.updated).toMatchObject({ value: 5000 })
  })

  it('never throws', async () => {
    const db = { from: () => { throw new Error('db down') } } as unknown as SupabaseClient
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await saveLeadDeal(db, ARGS)).toBe('failed')
  })
})

describe('parseLeadCheck', () => {
  it('reads the JSON, also inside a code fence', () => {
    expect(parseLeadCheck('```json\n{"title": "Website", "value": 15000}\n```')).toEqual({
      title: 'Website',
      value: 15000,
      summary: '',
    })
  })
  it('returns null for NONE or junk', () => {
    expect(parseLeadCheck('NONE')).toBeNull()
    expect(parseLeadCheck('none.')).toBeNull()
    expect(parseLeadCheck('maybe')).toBeNull()
  })
})
