import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../../test/sharedMutationLock.js'
import { snapshotEnv } from '../../../test/envSnapshot.js'
import { tinyfishProvider } from './tinyfish.js'

const ENV_KEYS = ['TINYFISH_API_KEY', 'WEB_SEARCH_TIMEOUT_SEC'] as const
const originalFetch = globalThis.fetch
let restoreEnv: () => void = () => {}

beforeEach(async () => {
  await acquireSharedMutationLock('WebSearchTool/providers/tinyfish.test.ts')
  restoreEnv = snapshotEnv(ENV_KEYS, { clear: true })
})

afterEach(() => {
  try {
    globalThis.fetch = originalFetch
    restoreEnv()
  } finally {
    releaseSharedMutationLock()
  }
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

describe('TinyFish search', () => {
  test('is configured only with a key', () => {
    expect(tinyfishProvider.isConfigured()).toBe(false)
    process.env.TINYFISH_API_KEY = '  '
    expect(tinyfishProvider.isConfigured()).toBe(false)
    process.env.TINYFISH_API_KEY = 'sk-tinyfish-test'
    expect(tinyfishProvider.isConfigured()).toBe(true)
  })

  test('sends the key in X-API-Key and maps title, url and snippet', async () => {
    process.env.TINYFISH_API_KEY = 'sk-tinyfish-test'
    let requestedUrl = ''
    let requestedInit: RequestInit | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(input)
      requestedInit = init
      return jsonResponse({
        query: 'example article',
        results: [
          {
            position: 1,
            title: 'Example',
            url: 'https://example.com/article',
            snippet: 'An example\n\narticle   body',
            site_name: 'example.com',
          },
          { title: '', url: 'https://example.org/untitled' },
          { title: 'No URL', snippet: 'skipped' },
        ],
      })
    }) as typeof fetch

    const output = await tinyfishProvider.search({ query: 'example article' })

    const url = new URL(requestedUrl)
    expect(url.origin + url.pathname).toBe('https://api.search.tinyfish.ai/')
    expect(url.searchParams.get('query')).toBe('example article')
    expect(url.searchParams.has('include_domains')).toBe(false)
    expect(url.searchParams.has('exclude_domains')).toBe(false)
    expect(requestedInit?.method).toBe('GET')
    expect(requestedInit?.headers).toHaveProperty('X-API-Key', 'sk-tinyfish-test')
    expect(output.providerName).toBe('tinyfish')
    expect(output.hits).toEqual([
      {
        title: 'Example',
        url: 'https://example.com/article',
        description: 'An example article body',
        source: 'example.com',
      },
      {
        title: 'https://example.org/untitled',
        url: 'https://example.org/untitled',
        description: undefined,
        source: 'example.org',
      },
    ])
  })

  test('sends domain filters as bare hosts and still drops blocked hits', async () => {
    process.env.TINYFISH_API_KEY = 'sk-tinyfish-test'
    let requestedUrl = ''
    globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
      requestedUrl = String(input)
      // The API can return pages from an excluded domain; they must not reach the model.
      return jsonResponse({
        results: [
          { title: 'Kept', url: 'https://docs.example.com/a', snippet: 'a' },
          { title: 'Blocked', url: 'https://www.github.com/x/y', snippet: 'b' },
          { title: 'Blocked sub', url: 'https://gist.github.com/z', snippet: 'c' },
        ],
      })
    }) as typeof fetch

    const output = await tinyfishProvider.search({
      query: 'docs',
      blocked_domains: ['https://www.GitHub.com/', 'github.com'],
    })

    const url = new URL(requestedUrl)
    expect(url.searchParams.get('exclude_domains')).toBe('github.com')
    expect(output.hits.map(hit => hit.title)).toEqual(['Kept'])
  })

  test('sends allowed domains as include_domains', async () => {
    process.env.TINYFISH_API_KEY = 'sk-tinyfish-test'
    let requestedUrl = ''
    globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
      requestedUrl = String(input)
      return jsonResponse({ results: [] })
    }) as typeof fetch

    await tinyfishProvider.search({ query: 'docs', allowed_domains: ['example.com', 'docs.example.org/path'] })

    expect(new URL(requestedUrl).searchParams.get('include_domains')).toBe('example.com,docs.example.org')
  })

  test('fails without a key and makes no request', async () => {
    let requested = false
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => {
      requested = true
      return jsonResponse({ results: [] })
    }) as typeof fetch

    await expect(tinyfishProvider.search({ query: 'anything' })).rejects.toThrow(/TINYFISH_API_KEY/)
    expect(requested).toBe(false)
  })

  test('reports an auth failure with a hint and never echoes the key', async () => {
    process.env.TINYFISH_API_KEY = 'sk-tinyfish-secret'
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ error: 'Invalid or expired API key sk-tinyfish-secret' }, 401)) as typeof fetch

    const message = await tinyfishProvider.search({ query: 'x' }).then(
      () => '',
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    )

    expect(message).toContain('TinyFish search error HTTP 401 (check TINYFISH_API_KEY)')
    expect(message).toContain('[redacted]')
    expect(message).not.toContain('sk-tinyfish-secret')
  })

  test('rejects a response without a results array', async () => {
    process.env.TINYFISH_API_KEY = 'sk-tinyfish-test'
    globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response('not json', { status: 200 })) as typeof fetch

    await expect(tinyfishProvider.search({ query: 'x' })).rejects.toThrow('TinyFish search returned an invalid response')
  })
})
