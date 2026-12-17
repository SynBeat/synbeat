import { DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS, OFFICIAL_MODEL_MAX_OUTPUT_TOKENS } from '@synbeat/types'
import type { OfficialModel } from './api'

export function officialModelOutput(value: Pick<OfficialModel, 'max_output_tokens' | 'max_output_tokens_ceiling'> | null) {
  const outputCeiling = value?.max_output_tokens_ceiling ?? OFFICIAL_MODEL_MAX_OUTPUT_TOKENS
  const outputTokens = Math.min(value?.max_output_tokens ?? DEFAULT_OFFICIAL_MODEL_MAX_OUTPUT_TOKENS, outputCeiling)
  return { outputCeiling, outputTokens }
}
