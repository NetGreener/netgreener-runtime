import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'

import {
  ExternalApiAggregator,
  StreamUsageMeter,
  _awaitPendingUsageParses,
  _resetOutboundInstrumentationForTests,
  attachStreamUsageMeter,
  clearExternalAggregator,
  extractUsageFromResponse,
  getExternalAggregator,
  installOutboundInstrumentation,
  providerForHost,
  tokensFromUsage,
  usageFromClientBody,
  usageFromSseText,
} from '../externalApiMeter.js'
import { runWithTenantContext, MAX_TENANT_BUCKETS, TENANT_OVERFLOW_ID } from '../tenantContext.js'
import { runWithRequestAttribution } from '../requestContext.js'
import { validateExternalApiV0 } from '../contract/validate.js'

it('external tenant overflow preserves all usage across retry merges', () => {
  const agg = new ExternalApiAggregator()
  for (let i = 0; i < 250; i++) {
    agg.record({ host: 'api.openai.com', tenantId: `a${i}`, inputTokens: 1 })
  }
  const snapshot = agg.takeSnapshot()
  for (let i = 0; i < 250; i++) {
    agg.record({ host: 'api.openai.com', tenantId: `b${i}`, inputTokens: 1 })
  }
  agg.mergeSnapshot(snapshot)
  const doc = agg.buildV0()!
  assert.equal(Object.keys(doc.by_tenant!).length, MAX_TENANT_BUCKETS)
  assert.equal(Object.values(doc.by_tenant!).reduce((sum, bucket) => sum + bucket.calls, 0), 500)
  assert.ok(doc.by_tenant![TENANT_OVERFLOW_ID].calls > 0)
  assert.equal(doc.providers[0].input_tokens, 500)
  assert.equal(Object.values(doc.by_tenant!).reduce((sum, bucket) => sum +
    Object.values(bucket.by_service_unit ?? {}).reduce((s, route) => s + route.providers.reduce((n, p) => n + p.calls, 0), 0), 0), 500)
  assert.equal(validateExternalApiV0(doc).ok, true)
})

const requireFromTest = createRequire(import.meta.url)

it('tenant route models survive retry snapshots and route overflow without mixing tenants', () => {
  const agg = new ExternalApiAggregator()
  let snapshot: ExternalApiAggregator | undefined
  for (const [tenant, model] of [['acme', 'model-a'], ['beta', 'model-b']]) {
    for (let index = 0; index < 40; index++) {
      agg.record({ host: 'api.openai.com', tenantId: tenant, serviceUnit: `POST /route-${index}`,
        inputTokens: 10, outputTokens: 5, model })
    }
    if (tenant === 'acme') snapshot = agg.takeSnapshot()
  }
  agg.mergeSnapshot(snapshot!)
  const doc = agg.buildV0()!
  for (const [tenant, model] of [['acme', 'model-a'], ['beta', 'model-b']]) {
    const bucket = doc.by_tenant![tenant]
    const routes = Object.values(bucket.by_service_unit!)
    assert.equal(bucket.calls, 40)
    assert.equal(routes.length, 33)
    assert.equal(routes.reduce((sum, route) => sum + route.providers.reduce((s, p) => s + p.calls, 0), 0), 40)
    assert.equal(routes.reduce((sum, route) => sum + route.providers.reduce((s, p) => s + (p.input_tokens ?? 0), 0), 0), 400)
    assert.deepEqual([...new Set(routes.flatMap(route => route.providers.flatMap(p => p.by_model?.map(m => m.model) ?? [])))], [model])
  }
  agg.clear()
  assert.equal(agg.buildV0(), null)
})

describe('providerForHost', () => {
  it('matches the shared observed identity scenarios without a catalog', () => {
    const scenarios = JSON.parse(readFileSync(resolve('../netgreener_contracts/fixtures/observed_provider_identity_v1.json'), 'utf8'))
    for (const scenario of scenarios.cases) {
      assert.equal(providerForHost(scenario.host), scenario.provider_key, scenario.host)
    }
  })

  it('preserves Foundry model usage in tenant and route buckets', () => {
    const agg = new ExternalApiAggregator()
    for (const host of ['resource.services.ai.azure.com', 'deployment.eastus.inference.ai.azure.com']) {
      agg.record({ host, model: 'gpt-4.1-nano', inputTokens: 12, outputTokens: 3,
        tenantId: 'foundry-tenant', serviceUnit: 'POST /chat' })
    }
    const doc = agg.buildV0()!
    const provider = doc.providers[0]
    assert.equal(provider.provider_key, 'azure_foundry')
    assert.equal(provider.calls, 2)
    assert.equal(provider.by_model![0].model, 'gpt-4.1-nano')
    assert.equal(provider.input_tokens, 24)
    assert.deepEqual(doc.by_tenant!['foundry-tenant'].providers[0], provider)
    const route = doc.by_service_unit!['POST /chat'] as { providers: typeof doc.providers }
    assert.deepEqual(route.providers[0], provider)
    assert.equal(validateExternalApiV0(doc).ok, true)
  })

  it('maps known OCR and LLM hosts', () => {
    assert.equal(
      providerForHost('eastus.api.cognitive.microsoft.com'),
      'azure_document_intelligence',
    )
    assert.equal(providerForHost('api.openai.com'), 'openai')
    assert.equal(providerForHost('us-central1-aiplatform.googleapis.com'), 'vertex')
    assert.equal(providerForHost('gmail.googleapis.com'), 'gmail')
    assert.equal(providerForHost('graph.microsoft.com'), 'microsoft_graph')
    assert.equal(providerForHost('api.pipedream.com'), 'pipedream')
    assert.equal(providerForHost('app.finmo.ca'), 'finmo')
    assert.equal(
      providerForHost('www.googleapis.com', 'https://www.googleapis.com/drive/v3/files'),
      'google_drive',
    )
    assert.equal(providerForHost('textract.us-east-1.amazonaws.com'), 'aws_textract')
  })

  it('falls back to registered domain', () => {
    assert.equal(providerForHost('api.example-vendor.com'), 'example-vendor.com')
  })
})

describe('tokensFromUsage', () => {
  it('does not invent input/output billing units from combined totals', () => {
    assert.deepEqual(tokensFromUsage({ total_tokens: 10 }), [0, 0])
    assert.deepEqual(tokensFromUsage({ input_tokens: 7, output_tokens: 3, total_tokens: 12 }), [7, 3])
    const clipped = usageFromSseText('clipped "model":"fixture","usage":{"total_tokens":10}}')
    assert.equal(clipped.input, 0)
    assert.equal(clipped.output, 0)
  })
  it('reads OpenAI chat usage', () => {
    const [input, output] = tokensFromUsage({
      prompt_tokens: 10,
      completion_tokens: 5,
    })
    assert.equal(input, 10)
    assert.equal(output, 5)
  })

  it('prefers non-zero input_tokens over empty prompt_tokens', () => {
    const [input, output] = tokensFromUsage({
      prompt_tokens: 0,
      completion_tokens: 0,
      input_tokens: 1200,
      output_tokens: 80,
    })
    assert.equal(input, 1200)
    assert.equal(output, 80)
  })
})

describe('usageFromSseText', () => {
  it('reads OpenAI chat usage from the last SSE chunk', () => {
    const extracted = usageFromSseText(
      'data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}\n' +
        'data: {"id":"1","model":"gpt-4o-mini","usage":{"prompt_tokens":10,"completion_tokens":3}}\n' +
        'data: [DONE]\n',
    )
    assert.equal(extracted.input, 10)
    assert.equal(extracted.output, 3)
    assert.equal(extracted.model, 'gpt-4o-mini')
  })

  it('reads nested OpenAI Responses usage', () => {
    const extracted = usageFromSseText(
      'event: response.completed\n' +
        'data: {"type":"response.completed","response":{"model":"gpt-4.1-mini",' +
        '"usage":{"input_tokens":21,"output_tokens":8,"total_tokens":29}}}\n\n',
    )
    assert.equal(extracted.input, 21)
    assert.equal(extracted.output, 8)
    assert.equal(extracted.model, 'gpt-4.1-mini')
  })

  it('keeps split Anthropic input and output events', () => {
    const extracted = usageFromSseText(
      'data: {"type":"message_start","message":{"model":"claude-3-5-sonnet",' +
        '"usage":{"input_tokens":17,"output_tokens":0}}}\n' +
        'data: {"type":"message_delta","usage":{"output_tokens":6}}\n',
    )
    assert.equal(extracted.input, 17)
    assert.equal(extracted.output, 6)
    assert.equal(extracted.model, 'claude-3-5-sonnet')
  })
})

describe('extractUsageFromResponse', () => {
  it('reads Gemini usageMetadata from JSON', async () => {
    const response = new Response(
      JSON.stringify({
        modelVersion: 'gemini-2.0-flash',
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12, totalTokenCount: 52 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
    const extracted = await extractUsageFromResponse(response, 'https://generativelanguage.googleapis.com/v1/models')
    assert.equal(extracted.input, 40)
    assert.equal(extracted.output, 12)
    assert.equal(extracted.model, 'gemini-2.0-flash')
  })

  it('reads usage from SSE even when content-type is not JSON', async () => {
    const body =
      'data: {"id":"1","model":"gpt-4o-mini","usage":{"prompt_tokens":4,"completion_tokens":2}}\n' +
      'data: [DONE]\n'
    const response = new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
    const extracted = await extractUsageFromResponse(response, 'https://api.openai.com/v1/chat/completions')
    assert.equal(extracted.input, 4)
    assert.equal(extracted.output, 2)
    assert.equal(extracted.model, 'gpt-4o-mini')
  })

  it('reads usage from HTTP error JSON bodies', async () => {
    const response = new Response(
      JSON.stringify({ usage: { prompt_tokens: 9, completion_tokens: 1 } }),
      { status: 429, headers: { 'content-type': 'application/json' } },
    )
    const extracted = await extractUsageFromResponse(response, 'https://api.openai.com/v1/chat/completions')
    assert.equal(extracted.input, 9)
    assert.equal(extracted.output, 1)
  })
})

describe('ExternalApiAggregator by_tenant', () => {
  beforeEach(() => {
    clearExternalAggregator()
  })

  it('buckets providers per tenant from context', () => {
    runWithTenantContext(
      { tenantId: 'org_acme', tenantSource: 'manual' },
      () => {
        getExternalAggregator().record({
          host: 'eastus.api.cognitive.microsoft.com',
          durationMs: 120,
          error: false,
          serviceUnit: 'POST /v1/documents/ocr',
        })
      },
    )
    runWithTenantContext(
      { tenantId: 'org_beta', tenantSource: 'manual' },
      () => {
        getExternalAggregator().record({
          host: 'eastus.api.cognitive.microsoft.com',
          durationMs: 80,
          error: false,
          serviceUnit: 'POST /v1/documents/ocr',
        })
        getExternalAggregator().record({
          host: 'eastus.api.cognitive.microsoft.com',
          durationMs: 90,
          error: true,
          serviceUnit: 'POST /v1/documents/ocr',
        })
      },
    )

    const payload = getExternalAggregator().buildV0()
    assert.ok(payload)
    assert.equal(payload!.collector, 'outbound_http')
    assert.equal(payload!.providers[0].provider_key, 'azure_document_intelligence')
    assert.equal(payload!.providers[0].calls, 3)
    assert.ok(payload!.by_tenant)
    assert.equal(payload!.by_tenant!.org_acme.calls, 1)
    assert.equal(payload!.by_tenant!.org_beta.calls, 2)
    assert.equal(payload!.by_tenant!.org_beta.errors, 1)
    assert.ok(payload!.by_service_unit)
    assert.equal(
      (payload!.by_service_unit!['POST /v1/documents/ocr'] as { calls: number }).calls,
      3,
    )

    const validated = validateExternalApiV0(payload)
    assert.equal(validated.ok, true, JSON.stringify(validated.issues))
  })

  it('skips localhost and excluded hosts', () => {
    const agg = new ExternalApiAggregator()
    agg.setExcludedHosts(['core-api.netgreener.com'])
    agg.record({ host: 'localhost', durationMs: 1 })
    agg.record({ host: 'core-api.netgreener.com', durationMs: 1 })
    agg.record({ host: 'api.openai.com', durationMs: 10 })
    const payload = agg.buildV0()
    assert.ok(payload)
    assert.equal(payload!.providers.length, 1)
    assert.equal(payload!.providers[0].provider_key, 'openai')
  })

  it('counts calls with usage separately from token-less streams', () => {
    const agg = new ExternalApiAggregator()
    agg.record({
      host: 'api.openai.com',
      durationMs: 10,
      inputTokens: 100,
      outputTokens: 50,
      model: 'gpt-4o-mini',
    })
    agg.record({ host: 'api.openai.com', durationMs: 8, model: 'gpt-4o-mini' })
    const payload = agg.buildV0()
    assert.ok(payload)
    assert.equal(payload!.providers[0].calls, 2)
    assert.equal(payload!.providers[0].calls_with_usage, 1)
    assert.equal(payload!.providers[0].by_model?.[0].calls, 2)
    assert.equal(payload!.providers[0].by_model?.[0].calls_with_usage, 1)
  })

  it('attributes service unit from request ALS', () => {
    clearExternalAggregator()
    runWithRequestAttribution({ serviceUnit: 'GET /health' }, () => {
      getExternalAggregator().record({
        host: 'api.stripe.com',
        durationMs: 5,
      })
    })
    const payload = getExternalAggregator().buildV0()
    assert.ok(payload?.by_service_unit?.['GET /health'])
  })

  it('preserves explicit tenantless and unknown call-entry snapshots', () => {
    clearExternalAggregator()
    runWithTenantContext({ tenantId: 'org_late', tenantSource: 'verified-auth' }, () => {
      runWithRequestAttribution({ serviceUnit: 'GET /after-auth' }, () => {
        getExternalAggregator().record({
          host: 'api.openai.com',
          durationMs: 10,
          serviceUnit: null,
          tenantId: null,
        })
      })
    })
    const payload = getExternalAggregator().buildV0()
    assert.ok(payload)
    assert.equal(payload!.by_tenant, undefined)
    assert.ok(payload!.by_service_unit?.__unknown__)
    assert.equal(
      (payload!.by_service_unit!.__unknown__ as { calls: number }).calls,
      1,
    )
  })
})

describe('installOutboundInstrumentation', () => {
  beforeEach(() => {
    _resetOutboundInstrumentationForTests()
  })
  afterEach(() => {
    _resetOutboundInstrumentationForTests()
  })

  it('meters Foundry v1 nano usage without a deployment in the URL', async () => {
    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = (async () => new Response(JSON.stringify({
        model: 'gpt-4.1-nano', usage: { input_tokens: 12, output_tokens: 3 },
      }), { headers: { 'content-type': 'application/json' } })) as typeof fetch
      installOutboundInstrumentation({ excludedHosts: [] })
      await fetch('https://resource.services.ai.azure.com/openai/v1/responses', { method: 'POST' })
      await _awaitPendingUsageParses()
      const row = getExternalAggregator().buildV0()!.providers[0]
      assert.equal(row.provider_key, 'azure_foundry')
      assert.deepEqual(row.models, ['gpt-4.1-nano'])
      assert.equal(row.input_tokens, 12)
      assert.equal(row.output_tokens, 3)
    } finally {
      _resetOutboundInstrumentationForTests()
      globalThis.fetch = originalFetch
    }
  })

  it('wraps fetch and records outbound calls', async () => {
    installOutboundInstrumentation({ excludedHosts: [] })
    const prev = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ usage: { prompt_tokens: 2, completion_tokens: 1 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    // Re-install over our stub is wrong — instead call aggregator via wrapped path:
    // Reset and wrap a custom base by temporarily assigning fetch then installing.
    _resetOutboundInstrumentationForTests()
    const stubFetch = (async () =>
      new Response(JSON.stringify({ usage: { prompt_tokens: 2, completion_tokens: 1 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    globalThis.fetch = stubFetch
    installOutboundInstrumentation()

    const res = await runWithTenantContext(
      { tenantId: 'org_acme', tenantSource: 'manual' },
      () => fetch('https://api.openai.com/v1/chat/completions'),
    )
    assert.equal(res.status, 200)

    const payload = getExternalAggregator().buildV0()
    assert.ok(payload)
    assert.equal(payload!.providers[0].provider_key, 'openai')
    assert.equal(payload!.providers[0].input_tokens, 2)
    assert.equal(payload!.by_tenant?.org_acme.calls, 1)

    globalThis.fetch = prev
  })

  it('records SSE usage without blocking the caller on headers', async () => {
    const prev = globalThis.fetch
    _resetOutboundInstrumentationForTests()
    const sse =
      'data: {"id":"1","model":"gpt-4o-mini","usage":{"prompt_tokens":8,"completion_tokens":3}}\n' +
      'data: [DONE]\n'
    globalThis.fetch = (async () =>
      new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as typeof fetch
    installOutboundInstrumentation()

    const res = await fetch('https://api.openai.com/v1/chat/completions')
    assert.equal(res.status, 200)
    await _awaitPendingUsageParses()

    const payload = getExternalAggregator().buildV0()
    assert.ok(payload)
    assert.equal(payload!.providers[0].provider_key, 'openai')
    assert.equal(payload!.providers[0].input_tokens, 8)
    assert.equal(payload!.providers[0].output_tokens, 3)

    globalThis.fetch = prev
  })

  it('records tokens from 429 JSON bodies', async () => {
    const prev = globalThis.fetch
    _resetOutboundInstrumentationForTests()
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ usage: { prompt_tokens: 9, completion_tokens: 1 } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    installOutboundInstrumentation()

    const res = await fetch('https://api.openai.com/v1/chat/completions')
    assert.equal(res.status, 429)

    const payload = getExternalAggregator().buildV0()
    assert.ok(payload)
    assert.equal(payload!.providers[0].errors, 1)
    assert.equal(payload!.providers[0].input_tokens, 9)
    assert.equal(payload!.providers[0].output_tokens, 1)

    globalThis.fetch = prev
  })
})

describe('usageFromClientBody', () => {
  it('reads OpenAI usage from axios-style JSON objects', () => {
    const extracted = usageFromClientBody(
      { model: 'gpt-4o-mini', usage: { prompt_tokens: 4, completion_tokens: 2 } },
      'https://api.openai.com/v1/chat/completions',
    )
    assert.equal(extracted.input, 4)
    assert.equal(extracted.output, 2)
    assert.equal(extracted.model, 'gpt-4o-mini')
  })

  it('does not consume stream-shaped bodies', () => {
    const streamLike = { pipe() {} }
    const extracted = usageFromClientBody(
      streamLike,
      'https://api.openai.com/v1/chat/completions',
    )
    assert.equal(extracted.input, 0)
    assert.equal(extracted.output, 0)
  })
})

describe('axios and undici soft wraps', () => {
  beforeEach(() => {
    _resetOutboundInstrumentationForTests()
  })
  afterEach(() => {
    _resetOutboundInstrumentationForTests()
  })

  it('meters axios when the optional peer is installed', async () => {
    let axios: import('axios').AxiosStatic
    try {
      axios = requireFromTest('axios') as import('axios').AxiosStatic
    } catch {
      // Optional peer missing in some environments — skip without failing the suite.
      return
    }

    installOutboundInstrumentation({ excludedHosts: [] })

    // Stub the http adapter so we never hit the network.
    const originalAdapter = axios.defaults.adapter
    axios.defaults.adapter = async (config: import('axios').InternalAxiosRequestConfig) => {
      return {
        data: { usage: { prompt_tokens: 11, completion_tokens: 3 }, model: 'gpt-4o-mini' },
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        config,
        request: {},
      }
    }

    try {
      await runWithTenantContext({ tenantId: 'org_axios', tenantSource: 'manual' }, () =>
        axios.get('https://api.openai.com/v1/chat/completions'),
      )

      const payload = getExternalAggregator().buildV0()
      assert.ok(payload)
      assert.equal(payload!.providers[0].provider_key, 'openai')
      assert.equal(payload!.providers[0].input_tokens, 11)
      assert.equal(payload!.providers[0].output_tokens, 3)
      assert.equal(payload!.by_tenant?.org_axios.calls, 1)
    } finally {
      axios.defaults.adapter = originalAdapter
    }
  })

  it('does not double-count when axios uses the fetch adapter', async () => {
    let axios: import('axios').AxiosStatic
    try {
      axios = requireFromTest('axios') as import('axios').AxiosStatic
    } catch {
      return
    }

    const prevFetch = globalThis.fetch
    let fetchHits = 0
    globalThis.fetch = (async () => {
      fetchHits += 1
      return new Response(
        JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 1 }, model: 'gpt-4o-mini' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      installOutboundInstrumentation({ excludedHosts: [] })
      const originalAdapter = axios.defaults.adapter
      axios.defaults.adapter = 'fetch'

      try {
        await axios.get('https://api.openai.com/v1/chat/completions')
        const payload = getExternalAggregator().buildV0()
        assert.ok(payload)
        assert.equal(fetchHits, 1)
        assert.equal(payload!.providers[0].calls, 1, 'axios+fetch must count once')
        assert.equal(payload!.providers[0].input_tokens, 5)
      } finally {
        axios.defaults.adapter = originalAdapter
      }
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('meters undici.request after body is consumed (deferred stream meter)', async () => {
    type UndiciMod = {
      request: (url: string) => Promise<{ statusCode: number; body: { dump: () => Promise<unknown> } }>
      MockAgent: new () => {
        disableNetConnect: () => void
        get: (origin: string) => {
          intercept: (opts: { path: string; method: string }) => {
            reply: (
              status: number,
              body: unknown,
              opts?: { headers?: Record<string, string> },
            ) => void
          }
        }
        close: () => Promise<void>
      }
      setGlobalDispatcher: (d: unknown) => void
      getGlobalDispatcher: () => unknown
    }
    let undici: UndiciMod
    try {
      // Must use the same CJS resolve path installOutboundInstrumentation patches.
      undici = requireFromTest('undici') as UndiciMod
    } catch {
      return
    }

    installOutboundInstrumentation({ excludedHosts: [] })

    const { MockAgent, setGlobalDispatcher, getGlobalDispatcher } = undici
    const previous = getGlobalDispatcher()
    const agent = new MockAgent()
    agent.disableNetConnect()
    setGlobalDispatcher(agent)
    const pool = agent.get('https://api.openai.com')
    pool
      .intercept({ path: '/v1/models', method: 'GET' })
      .reply(200, { data: [] }, { headers: { 'content-type': 'application/json' } })

    try {
      const res = await undici.request('https://api.openai.com/v1/models')
      assert.equal(res.statusCode, 200)
      // Deferred until body consumption (Python stream-meter twin).
      assert.equal(getExternalAggregator().buildV0(), null)
      await res.body.dump()
      await _awaitPendingUsageParses()

      const payload = getExternalAggregator().buildV0()
      assert.ok(payload)
      assert.equal(payload!.providers[0].provider_key, 'openai')
      assert.equal(payload!.providers[0].calls, 1)
      assert.equal(payload!.providers[0].input_tokens ?? 0, 0)
      assert.equal(payload!.providers[0].output_tokens ?? 0, 0)
    } finally {
      setGlobalDispatcher(previous)
      await agent.close()
    }
  })

  it('recovers undici SSE usage tokens when the body is read', async () => {
    type UndiciMod = {
      request: (
        url: string,
        opts?: { method?: string },
      ) => Promise<{
        statusCode: number
        body: { text: () => Promise<string> }
      }>
      MockAgent: new () => {
        disableNetConnect: () => void
        get: (origin: string) => {
          intercept: (opts: { path: string; method: string }) => {
            reply: (
              status: number,
              body: unknown,
              opts?: { headers?: Record<string, string> },
            ) => void
          }
        }
        close: () => Promise<void>
      }
      setGlobalDispatcher: (d: unknown) => void
      getGlobalDispatcher: () => unknown
    }
    let undici: UndiciMod
    try {
      undici = requireFromTest('undici') as UndiciMod
    } catch {
      return
    }

    installOutboundInstrumentation({ excludedHosts: [] })
    const { MockAgent, setGlobalDispatcher, getGlobalDispatcher } = undici
    const previous = getGlobalDispatcher()
    const agent = new MockAgent()
    agent.disableNetConnect()
    setGlobalDispatcher(agent)
    const pool = agent.get('https://api.openai.com')
    const sse =
      'data: {"id":"1"}\n\n' +
      'data: {"usage":{"prompt_tokens":21,"completion_tokens":7},"model":"gpt-4o-mini"}\n\n'
    pool
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(200, sse, { headers: { 'content-type': 'text/event-stream' } })

    try {
      // Mock intercept is POST; undici defaults to GET if method omitted.
      const res = await undici.request(
        'https://api.openai.com/v1/chat/completions',
        { method: 'POST' },
      )
      assert.equal(res.statusCode, 200)
      await res.body.text()
      await _awaitPendingUsageParses()
      const payload = getExternalAggregator().buildV0()
      assert.ok(payload)
      assert.equal(payload!.providers[0].input_tokens, 21)
      assert.equal(payload!.providers[0].output_tokens, 7)
      assert.equal(payload!.providers[0].calls_with_usage, 1)
    } finally {
      setGlobalDispatcher(previous)
      await agent.close()
    }
  })

  it('recovers axios responseType=stream SSE usage tokens', async () => {
    let axios: import('axios').AxiosStatic
    try {
      axios = requireFromTest('axios') as import('axios').AxiosStatic
    } catch {
      return
    }

    installOutboundInstrumentation({ excludedHosts: [] })
    const originalAdapter = axios.defaults.adapter
    axios.defaults.adapter = async (config: import('axios').InternalAxiosRequestConfig) => {
      const stream = new PassThrough()
      queueMicrotask(() => {
        stream.write(
          'data: {"usage":{"prompt_tokens":15,"completion_tokens":6},"model":"gpt-4o-mini"}\n\n',
        )
        stream.end()
      })
      return {
        data: stream,
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/event-stream' },
        config: { ...config, responseType: 'stream' },
        request: {},
      }
    }

    try {
      const res = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        {},
        { responseType: 'stream' },
      )
      assert.equal(getExternalAggregator().buildV0(), null)
      const chunks: Buffer[] = []
      for await (const chunk of res.data as PassThrough) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      }
      assert.ok(Buffer.concat(chunks).length > 0)
      await _awaitPendingUsageParses()
      const payload = getExternalAggregator().buildV0()
      assert.ok(payload)
      assert.equal(payload!.providers[0].input_tokens, 15)
      assert.equal(payload!.providers[0].output_tokens, 6)
    } finally {
      axios.defaults.adapter = originalAdapter
    }
  })
})

describe('StreamUsageMeter', () => {
  beforeEach(() => {
    clearExternalAggregator()
  })

  it('feeds SSE chunks and records once on finish', async () => {
    const meter = new StreamUsageMeter({
      host: 'api.openai.com',
      url: 'https://api.openai.com/v1/chat/completions',
      start: performance.now(),
      error: false,
      serviceUnit: null,
      tenantId: null,
    })
    meter.feed('data: {"usage":{"prompt_tokens":3,"completion_tokens":2}}\n')
    meter.finish()
    await meter.whenFinished()
    const payload = getExternalAggregator().buildV0()
    assert.ok(payload)
    assert.equal(payload!.providers[0].input_tokens, 3)
    assert.equal(payload!.providers[0].output_tokens, 2)
  })

  it('attachStreamUsageMeter tees async iterator chunks', async () => {
    const chunks = [
      Buffer.from('data: {"usage":{"prompt_tokens":8,"completion_tokens":1}}\n'),
    ]
    const body = {
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c
      },
    }
    const meter = new StreamUsageMeter({
      host: 'api.openai.com',
      url: 'https://api.openai.com/v1/chat/completions',
      start: performance.now(),
      error: false,
      serviceUnit: null,
      tenantId: null,
    })
    assert.equal(attachStreamUsageMeter(body, meter), true)
    const seen: Buffer[] = []
    for await (const c of body as AsyncIterable<Buffer>) seen.push(c)
    await meter.whenFinished()
    assert.equal(seen.length, 1)
    const payload = getExternalAggregator().buildV0()
    assert.ok(payload)
    assert.equal(payload!.providers[0].input_tokens, 8)
  })
})
