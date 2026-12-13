import { describe, it, expect } from 'vitest'
import {
  AI_BUSINESS_REPLY_PREFIX,
  buildBusinessInstructions,
  buildClassifierPrompt,
  businessFromReplyId,
  combineInstructions,
  isBusinessReplyId,
  isGreeting,
  parseClassification,
  parseSwitch,
  pickerOptions,
  type AiBusiness,
} from './businesses'
import { parseBusinessInput } from './business-input'
import { mergeConsecutive, toAnthropicMessage, toOpenAiMessage } from './providers/shared'

const biz = (id: string, name: string, extra: Partial<AiBusiness> = {}): AiBusiness => ({
  id,
  name,
  buttonLabel: name,
  description: `${name} description`,
  instructions: `${name} rules`,
  ...extra,
})
const A = biz('a', 'Alpha')
const B = biz('b', 'Beta')
const C = biz('c', 'Gamma')
const D = biz('d', 'Delta')

describe('business recognition helpers', () => {
  it('reads the classifier answer', () => {
    expect(parseClassification('2', [A, B])).toBe(B)
    expect(parseClassification(' 1\n', [A, B])).toBe(A)
    expect(parseClassification('0', [A, B])).toBeNull()
    expect(parseClassification('3', [A, B])).toBeNull()
    expect(parseClassification('not sure', [A, B])).toBeNull()
  })

  it('lists every business in the classifier prompt', () => {
    const prompt = buildClassifierPrompt([A, B])
    expect(prompt).toContain('1. Alpha — Alpha description')
    expect(prompt).toContain('2. Beta — Beta description')
  })

  it('recognises our own button ids only', () => {
    expect(businessFromReplyId(`${AI_BUSINESS_REPLY_PREFIX}b`, [A, B])).toBe(B)
    expect(businessFromReplyId(`${AI_BUSINESS_REPLY_PREFIX}zzz`, [A, B])).toBeNull()
    expect(businessFromReplyId('b', [A, B])).toBeNull()
    expect(isBusinessReplyId(`${AI_BUSINESS_REPLY_PREFIX}x`)).toBe(true)
    expect(isBusinessReplyId('flow:x')).toBe(false)
    expect(isBusinessReplyId(null)).toBe(false)
  })

  it('reads and strips switch markers', () => {
    expect(parseSwitch('[[SWITCH:2]]', [A, B])).toEqual({ target: B, text: '' })
    expect(parseSwitch('[[switch: 9]]', [A, B])).toEqual({ target: null, text: '' })
    expect(parseSwitch('Hello', [A, B])).toEqual({ target: null, text: 'Hello' })
  })

  it('only offers switching when other businesses exist', () => {
    const shared = buildBusinessInstructions(A, [A, B])
    expect(shared).toContain('[[SWITCH:n]]')
    expect(shared).toContain('Alpha rules')
    expect(shared).not.toContain('Beta rules')
    expect(buildBusinessInstructions(A, [A])).not.toContain('SWITCH')
  })

  it('joins account and business instructions', () => {
    expect(combineInstructions(' general ', 'business')).toBe('general\n\nbusiness')
    expect(combineInstructions(null, 'business')).toBe('business')
    expect(combineInstructions('', '')).toBeNull()
  })

  it('uses buttons up to three businesses, a list beyond', () => {
    expect(pickerOptions([A, B, C]).kind).toBe('buttons')
    const list = pickerOptions([A, B, C, D])
    expect(list.kind).toBe('list')
    if (list.kind === 'list') expect(list.rows).toHaveLength(4)
  })
})

describe('parseBusinessInput', () => {
  it('requires a name and defaults the button label to it', () => {
    expect(parseBusinessInput({}, false)).toEqual({ ok: false, error: 'nameInvalid' })
    expect(parseBusinessInput({ name: ' Shop ' }, false)).toEqual({
      ok: true,
      value: { name: 'Shop', button_label: 'Shop' },
    })
  })

  it('rejects a button label over 20 characters', () => {
    expect(
      parseBusinessInput({ name: 'x', button_label: 'a'.repeat(21) }, false),
    ).toEqual({ ok: false, error: 'buttonLabelInvalid' })
  })

  it('allows partial updates but not empty ones', () => {
    expect(parseBusinessInput({ is_active: false }, true)).toEqual({
      ok: true,
      value: { is_active: false },
    })
    expect(parseBusinessInput({}, true)).toEqual({ ok: false, error: 'nothingToUpdate' })
  })
})

describe('image turns on the wire', () => {
  const img = { mimeType: 'image/png', base64: 'AAAA' }

  it('keeps plain turns as strings', () => {
    expect(toOpenAiMessage({ role: 'user', content: 'hi' })).toEqual({ role: 'user', content: 'hi' })
    expect(toAnthropicMessage({ role: 'user', content: 'hi' })).toEqual({ role: 'user', content: 'hi' })
  })

  it('sends images as content parts', () => {
    expect(toOpenAiMessage({ role: 'user', content: 'see', images: [img] })).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'see' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    })
    expect(toAnthropicMessage({ role: 'user', content: 'see', images: [img] })).toEqual({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'text', text: 'see' },
      ],
    })
  })

  it('keeps images when merging turns', () => {
    expect(
      mergeConsecutive([
        { role: 'user', content: 'a' },
        { role: 'user', content: 'b', images: [img] },
      ]),
    ).toEqual([{ role: 'user', content: 'a\n\nb', images: [img] }])
  })
})

describe('isGreeting', () => {
  it('spots bare greetings', () => {
    for (const g of ['hi', 'Hii!!', 'Heloo', 'hello there', 'Hey', 'Namaste 🙏', 'good morning', 'hlo']) {
      expect(isGreeting(g)).toBe(true)
    }
  })
  it('ignores real questions', () => {
    for (const q of ['hi, what is the price of class 10?', 'I need a human', 'java course fees', '']) {
      expect(isGreeting(q)).toBe(false)
    }
  })
})
