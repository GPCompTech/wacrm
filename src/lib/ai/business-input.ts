// Validation for the businesses API (shared by POST and PATCH).

export const BUSINESS_LIMITS = {
  name: 60,
  buttonLabel: 20,
  description: 2000,
  instructions: 8000,
} as const

export interface BusinessInput {
  name?: string
  button_label?: string
  description?: string
  instructions?: string
  sort_order?: number
  is_active?: boolean
}

/**
 * Read and check a business body. `partial` (PATCH) allows any subset;
 * otherwise name is required and button_label defaults to the name.
 * Returns the clean fields, or an error key under `Api.ai.businesses`.
 */
export function parseBusinessInput(
  body: unknown,
  partial: boolean,
): { ok: true; value: BusinessInput } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'invalidBody' }
  const b = body as Record<string, unknown>
  const value: BusinessInput = {}

  const text = (key: string): string | undefined =>
    typeof b[key] === 'string' ? (b[key] as string).trim() : undefined

  const name = text('name')
  if (name !== undefined) {
    if (!name || name.length > BUSINESS_LIMITS.name) return { ok: false, error: 'nameInvalid' }
    value.name = name
  } else if (!partial) {
    return { ok: false, error: 'nameInvalid' }
  }

  const label = text('button_label')
  if (label !== undefined && label !== '') {
    if (label.length > BUSINESS_LIMITS.buttonLabel) {
      return { ok: false, error: 'buttonLabelInvalid' }
    }
    value.button_label = label
  } else if (!partial && value.name) {
    if (value.name.length > BUSINESS_LIMITS.buttonLabel) {
      return { ok: false, error: 'buttonLabelInvalid' }
    }
    value.button_label = value.name
  }

  const description = text('description')
  if (description !== undefined) {
    if (description.length > BUSINESS_LIMITS.description) {
      return { ok: false, error: 'descriptionTooLong' }
    }
    value.description = description
  }

  const instructions = text('instructions')
  if (instructions !== undefined) {
    if (instructions.length > BUSINESS_LIMITS.instructions) {
      return { ok: false, error: 'instructionsTooLong' }
    }
    value.instructions = instructions
  }

  if (typeof b.sort_order === 'number' && Number.isInteger(b.sort_order)) {
    value.sort_order = b.sort_order
  }
  if (typeof b.is_active === 'boolean') value.is_active = b.is_active

  if (partial && Object.keys(value).length === 0) {
    return { ok: false, error: 'nothingToUpdate' }
  }
  return { ok: true, value }
}
