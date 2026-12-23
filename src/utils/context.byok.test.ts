import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getAutoCompactThreshold } from '../services/compact/autoCompact.js'
import {
  getContextWindowForModel,
  MODEL_CONTEXT_WINDOW_DEFAULT,
} from './context.js'
import {
  getModelCapability,
  parseModelCapability,
  refreshModelCapabilities,
} from './model/modelCapabilities.js'

const SAVED_ENV_KEYS = [
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'CLAUDE_CONFIG_DIR',
  'NCODE_CONFIG_DIR',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'ANTHROPIC_API_KEY',
  'NOUMENA_API_KEY',
  'NCODE_BUILD_MODE',
  'USER_TYPE',
  'CLAUDE_CODE_DISABLE_1M_CONTEXT',
] as const

describe('BYOK context window resolution (#68)', () => {
  const savedEnv: Record<string, string | undefined> = {}
  const originalFetch = globalThis.fetch
  const originalMacro = (globalThis as { MACRO?: unknown }).MACRO
  let tempConfigDir: string

  beforeEach(() => {
    for (const key of SAVED_ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    ;(globalThis as { MACRO?: unknown }).MACRO = { VERSION: '0.1.0-test' }
    tempConfigDir = mkdtempSync(join(tmpdir(), 'ncode-byok-ctx-'))
    process.env.CLAUDE_CONFIG_DIR = tempConfigDir
    process.env.NCODE_CONFIG_DIR = tempConfigDir
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    ;(globalThis as { MACRO?: unknown }).MACRO = originalMacro
    for (const key of SAVED_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
    rmSync(tempConfigDir, { recursive: true, force: true })
  })

  it('honors CLAUDE_CODE_MAX_CONTEXT_TOKENS in external/public builds', () => {
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '1048576'
    expect(getContextWindowForModel('k3')).toBe(1_048_576)

    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '0'
    expect(getContextWindowForModel('k3')).toBe(MODEL_CONTEXT_WINDOW_DEFAULT)

    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = 'not-a-number'
    expect(getContextWindowForModel('k3')).toBe(MODEL_CONTEXT_WINDOW_DEFAULT)
  })

  it('normalizes OpenAI-compatible context window fields from /models entries', () => {
    expect(
      parseModelCapability({ id: 'k3', context_length: 1_048_576 }),
    ).toEqual({
      id: 'k3',
      max_input_tokens: 1_048_576,
    })

    expect(
      parseModelCapability({
        id: 'groq-model',
        context_window: 524_288,
        max_completion_tokens: 16_384,
      }),
    ).toEqual({
      id: 'groq-model',
      max_input_tokens: 524_288,
      max_tokens: 16_384,
    })

    expect(
      parseModelCapability({
        id: 'vllm-model',
        max_model_len: 262_144,
        max_output_tokens: 8_192,
      }),
    ).toEqual({
      id: 'vllm-model',
      max_input_tokens: 262_144,
      max_tokens: 8_192,
    })

    expect(
      parseModelCapability({
        id: 'prefer-explicit',
        max_input_tokens: 400_000,
        context_length: 1_000_000,
      }),
    ).toEqual({
      id: 'prefer-explicit',
      max_input_tokens: 400_000,
    })

    expect(parseModelCapability({ context_length: 1_000_000 })).toBeUndefined()
  })

  it('caches and applies server-advertised context_length for BYOK OpenAI-compat endpoints', async () => {
    process.env.OPENAI_API_KEY = 'test-byok-key'
    process.env.OPENAI_BASE_URL = 'https://api.example-byok.test/v1'
    process.env.OPENAI_MODEL = 'k3'

    const requestedUrls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      requestedUrls.push(url)
      return new Response(
        JSON.stringify({
          data: [
            { id: 'k3', object: 'model', context_length: 1_048_576 },
            { id: 'small-model', object: 'model', context_length: 131_072 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    await refreshModelCapabilities()

    expect(requestedUrls).toEqual(['https://api.example-byok.test/v1/models'])
    expect(getModelCapability('k3')).toEqual({
      id: 'k3',
      max_input_tokens: 1_048_576,
    })
    expect(getContextWindowForModel('k3')).toBe(1_048_576)
    expect(getAutoCompactThreshold('k3')).toBeGreaterThan(1_000_000)
    expect(getContextWindowForModel('small-model')).toBe(131_072)

    // Explicit env override still takes precedence over cached capabilities.
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = '500000'
    expect(getContextWindowForModel('k3')).toBe(500_000)
    delete process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS

    // Switching to another BYOK endpoint uses a separate cache file.
    process.env.OPENAI_BASE_URL = 'https://api.other-byok.test/v1'
    expect(getModelCapability('k3')).toBeUndefined()
    expect(getContextWindowForModel('k3')).toBe(MODEL_CONTEXT_WINDOW_DEFAULT)
  })
})
