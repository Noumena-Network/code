import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { mkdir, writeFile } from 'fs/promises'
import isEqual from 'lodash-es/isEqual.js'
import memoize from 'lodash-es/memoize.js'
import { join } from 'path'
import { z } from 'zod/v4'
import { OAUTH_BETA_HEADER } from '../../constants/oauth.js'
import { getInferenceClient } from '../../services/api/inferenceClient.js'
import { logForDebugging } from '../debug.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { getAuthHeaders } from '../http.js'
import { safeParseJSON } from '../json.js'
import { lazySchema } from '../lazySchema.js'
import { isEssentialTrafficOnly } from '../privacyLevel.js'
import { jsonStringify } from '../slowOperations.js'
import { getCurrentSubscriptionSessionState } from '../subscriptionSession.js'
import {
  getAPIProvider,
  getOpenAICompatBaseUrl,
  isFirstPartyNoumenaBaseUrl,
  isOpenAICompatByokActive,
} from './providers.js'

// .strip() — don't persist internal-only fields (mycro_deployments etc.) to disk
const ModelCapabilitySchema = lazySchema(() =>
  z
    .object({
      id: z.string(),
      max_input_tokens: z.number().optional(),
      max_tokens: z.number().optional(),
    })
    .strip(),
)

const CacheFileSchema = lazySchema(() =>
  z.object({
    models: z.array(ModelCapabilitySchema()),
    timestamp: z.number(),
  }),
)

export type ModelCapability = z.infer<ReturnType<typeof ModelCapabilitySchema>>

function positiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined
}

/**
 * Normalize a model entry from either first-party `/v1/models` or an
 * OpenAI-compatible BYOK `/v1/models` response (which commonly advertises
 * `context_length`, `context_window`, or `max_model_len`).
 */
export function parseModelCapability(entry: unknown): ModelCapability | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const raw = entry as Record<string, unknown>
  const maxInputTokens =
    positiveFiniteNumber(raw.max_input_tokens) ??
    positiveFiniteNumber(raw.context_length) ??
    positiveFiniteNumber(raw.context_window) ??
    positiveFiniteNumber(raw.max_model_len)
  const maxTokens =
    positiveFiniteNumber(raw.max_tokens) ??
    positiveFiniteNumber(raw.max_completion_tokens) ??
    positiveFiniteNumber(raw.max_output_tokens)
  const result = ModelCapabilitySchema().safeParse({
    id: raw.id,
    ...(maxInputTokens !== undefined ? { max_input_tokens: maxInputTokens } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
  })
  return result.success ? result.data : undefined
}

function getCacheDir(): string {
  return join(getClaudeConfigHomeDir(), 'cache')
}

function getCachePath(): string {
  if (isOpenAICompatByokActive()) {
    const baseUrl = (getOpenAICompatBaseUrl() ?? '')
      .replace(/\/+$/, '')
      .toLowerCase()
    const key = createHash('sha256').update(baseUrl).digest('hex').slice(0, 12)
    return join(getCacheDir(), `model-capabilities-byok-${key}.json`)
  }
  return join(getCacheDir(), 'model-capabilities.json')
}

function isModelCapabilitiesEligible(): boolean {
  if (isOpenAICompatByokActive()) return true
  if ((process.env.NCODE_BUILD_MODE !== 'noumena' && process.env.USER_TYPE !== 'ant')) return false
  if (getAPIProvider() !== 'firstParty') return false
  if (!isFirstPartyNoumenaBaseUrl()) return false
  return true
}

// Longest-id-first so substring match prefers most specific; secondary key for stable isEqual
function sortForMatching(models: ModelCapability[]): ModelCapability[] {
  return [...models].sort(
    (a, b) => b.id.length - a.id.length || a.id.localeCompare(b.id),
  )
}

// Keyed on cache path so tests that set CLAUDE_CONFIG_DIR get a fresh read
const loadCache = memoize(
  (path: string): ModelCapability[] | null => {
    try {
      // eslint-disable-next-line custom-rules/no-sync-fs -- memoized; called from sync getContextWindowForModel
      const raw = readFileSync(path, 'utf-8')
      const parsed = CacheFileSchema().safeParse(safeParseJSON(raw, false))
      return parsed.success ? parsed.data.models : null
    } catch {
      return null
    }
  },
  path => path,
)

export function getModelCapability(model: string): ModelCapability | undefined {
  if (!isModelCapabilitiesEligible()) return undefined
  const cached = loadCache(getCachePath())
  if (!cached || cached.length === 0) return undefined
  const m = model.toLowerCase()
  const exact = cached.find(c => c.id.toLowerCase() === m)
  if (exact) return exact
  return cached.find(c => m.includes(c.id.toLowerCase()))
}

export async function refreshModelCapabilities(): Promise<void> {
  if (!isModelCapabilitiesEligible()) return
  if (isEssentialTrafficOnly()) return
  const isByok = isOpenAICompatByokActive()
  if (!isByok && getAuthHeaders().error) {
    logForDebugging('[modelCapabilities] skipped: no auth available')
    return
  }

  try {
    const inferenceClient = await getInferenceClient({ maxRetries: 1 })
    const betas =
      !isByok &&
      getCurrentSubscriptionSessionState().isOauthBackedFirstPartySession
        ? [OAUTH_BETA_HEADER]
        : undefined
    const parsed: ModelCapability[] = []
    for await (const entry of inferenceClient.listModels({ betas })) {
      const capability = parseModelCapability(entry)
      if (capability) parsed.push(capability)
    }
    if (parsed.length === 0) return

    const path = getCachePath()
    const models = sortForMatching(parsed)
    if (isEqual(loadCache(path), models)) {
      logForDebugging('[modelCapabilities] cache unchanged, skipping write')
      return
    }

    await mkdir(getCacheDir(), { recursive: true })
    await writeFile(path, jsonStringify({ models, timestamp: Date.now() }), {
      encoding: 'utf-8',
      mode: 0o600,
    })
    loadCache.cache.delete(path)
    logForDebugging(`[modelCapabilities] cached ${models.length} models`)
  } catch (error) {
    logForDebugging(
      `[modelCapabilities] fetch failed: ${error instanceof Error ? error.message : 'unknown'}`,
    )
  }
}
