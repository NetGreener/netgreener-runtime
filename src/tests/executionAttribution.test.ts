import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import {
  runWithExecution, currentExecutionContext, newExecutionContext, executionCarrier,
  executionHeaders, EXECUTION_HEADER, type ExecutionContext,
  validateExecutionContext,
  executionLinksSnapshot, acknowledgeExecutionLinks,
} from '../requestContext.js'
import { ExternalApiAggregator, StreamUsageMeter, getExternalAggregator, clearExternalAggregator } from '../externalApiMeter.js'
import { runWithTenantContext } from '../tenantContext.js'
import { validateExternalApiV0, validateExecutionCallsV1, validateRuntimeSessionMetadata } from '../contract/validate.js'

const fixture = JSON.parse(readFileSync(new URL('../../fixtures/execution_attribution_v1.json', import.meta.url), 'utf8')) as {
  carrier_cases: Array<{ name: string; carrier: unknown; state: string }>
  context_cases: Array<{ name: string; value: unknown; valid: boolean }>
  call_cases: Array<{ name: string; value: unknown; valid: boolean; repeat_calls?: number }>
}

for (const scenario of fixture.context_cases) test(`execution context validation: ${scenario.name}`, () => {
  assert.equal(Boolean(validateExecutionContext(scenario.value)), scenario.valid)
})
for (const scenario of fixture.call_cases) test(`execution call validation: ${scenario.name}`, () => {
  let input = scenario.value
  if (scenario.repeat_calls) {
    const obj = input as { calls: unknown[] }
    input = { ...obj, calls: Array(scenario.repeat_calls).fill(obj.calls[0]) }
  }
  const result = validateExecutionCallsV1(input)
  assert.equal(result.ok, scenario.valid, JSON.stringify(result.issues))
})

for (const scenario of fixture.carrier_cases) test(`execution boundary: ${scenario.name}`, () => {
  runWithExecution({ carrier: scenario.carrier, boundary: true }, () => {
    const context = currentExecutionContext()!
    assert.equal(context.link_state, scenario.state)
    if (scenario.state === 'propagated') {
      const carrier = typeof scenario.carrier === 'string' ? JSON.parse(scenario.carrier) : scenario.carrier as Record<string, unknown>
      assert.equal(context.execution_id, carrier.execution_id)
      assert.equal(context.parent_step_id, carrier.step_id)
    } else assert.equal(context.parent_step_id, null)
  })
  assert.equal(currentExecutionContext(), null)
})

test('nested concurrent scopes isolate identities and clean up after rejection', async () => {
  await Promise.all(['a'.repeat(32), 'b'.repeat(32)].map(executionId => runWithExecution({ executionId }, async () => {
    const root = currentExecutionContext()!
    await runWithExecution({}, async () => {
      const step = currentExecutionContext()!
      await Promise.resolve()
      assert.equal(step.execution_id, executionId)
      assert.equal(step.parent_step_id, root.step_id)
      assert.equal(currentExecutionContext(), step)
    })
    assert.equal(currentExecutionContext(), root)
    await assert.rejects(runWithExecution({}, async () => { throw new Error('cancelled') }), /cancelled/)
    assert.equal(currentExecutionContext(), root)
  })))
  assert.equal(currentExecutionContext(), null)
})

test('carrier and explicit HTTP headers contain correlation only', () => {
  runWithExecution({}, () => {
    const ctx = currentExecutionContext()!
    const carrier = executionCarrier()!
    assert.deepEqual(Object.keys(carrier).sort(), ['execution_id', 'schema_version', 'step_id'])
    assert.deepEqual(JSON.parse(executionHeaders()[EXECUTION_HEADER]), carrier)
    ;(carrier as { execution_id: string }).execution_id = 'b'.repeat(32)
    assert.equal(currentExecutionContext(), ctx)
    assert.notEqual(executionCarrier()!.execution_id, carrier.execution_id)
  })
  assert.deepEqual(executionHeaders(), {})
})

test('stream completion retains original execution and tenant after scope exit', () => {
  clearExternalAggregator()
  let root: ExecutionContext
  let stream!: StreamUsageMeter
  runWithExecution({ executionId: 'a'.repeat(32) }, () => {
    root = currentExecutionContext()!
    stream = new StreamUsageMeter({ host: 'api.openai.com', url: 'https://api.openai.com/v1/responses',
      start: performance.now(), error: false, serviceUnit: 'task:agent', tenantId: 'tenant-a',
      executionContext: newExecutionContext() })
  })
  runWithTenantContext({ tenantId: 'tenant-b', tenantSource: 'manual' }, () => runWithExecution({ executionId: 'b'.repeat(32) }, () => {
    stream.feed('data: {"usage":{"input_tokens":7,"output_tokens":3}}\n\n')
    stream.finish()
    stream.finish()
  }))
  const payload = getExternalAggregator().buildV0()!
  const row = payload.execution_calls_v1!.calls[0]
  assert.equal(row.execution_context.execution_id, root!.execution_id)
  assert.equal(row.execution_context.parent_step_id, root!.step_id)
  assert.equal(row.tenant_id, 'tenant-a')
  assert.equal(row.input_tokens, 7)
  assert.equal(payload.providers[0].calls, 1)
  assert.equal(validateExternalApiV0(payload).ok, true)
  clearExternalAggregator()
})

test('linked evidence is bounded and snapshot restore does not change billing counts', () => {
  const agg = new ExternalApiAggregator()
  runWithExecution({}, () => {
    for (let index = 0; index < 205; index++) agg.record({ host: 'api.openai.com', inputTokens: 2, executionContext: newExecutionContext() })
  })
  const snapshot = agg.takeSnapshot()
  assert.equal(agg.buildV0(), null)
  agg.mergeSnapshot(snapshot)
  const payload = agg.buildV0()!
  assert.equal(payload.providers[0].calls, 205)
  assert.equal(payload.execution_calls_v1!.calls.length, 200)
  assert.equal(payload.execution_calls_v1!.dropped, 5)
  assert.equal(payload.execution_calls_v1!.coverage, 'partial')
  assert.equal(validateExternalApiV0(payload).ok, true)
  agg.clear()
  assert.equal(agg.buildV0(), null)
  agg.record({ host: 'api.openai.com', executionContext: newExecutionContext() })
  assert.equal(agg.buildV0()!.execution_calls_v1!.calls[0].token_usage_status, 'unknown_or_zero')
})

test('execution links use shared bounded contract and acknowledgement preserves later scopes', () => {
  const spec = JSON.parse(readFileSync(new URL('../../../netgreener_contracts/fixtures/execution_links_v1.json', import.meta.url), 'utf8'))
  const metadata = (packet: unknown) => ({ execution_links_v1: packet, external_api_v0: { schema: 'external_api_v0', collector: 'outbound_http', providers: [] } })
  const invalidLinks = (packet: unknown) => validateRuntimeSessionMetadata(metadata(packet)).issues.some(issue => issue.path.startsWith('execution_links_v1'))
  assert.equal(invalidLinks(spec.packet), false)
  for (const name of spec.invalid_cases) {
    const packet = structuredClone(spec.packet)
    if (name === 'future_schema') packet.schema_version = 2
    if (name === 'extra_content') packet.links[0].source = 'private'
    if (name === 'self_parent') packet.links[0].execution_context.parent_step_id = 'c'.repeat(32)
    if (name === 'too_many_links') packet.links = Array(201).fill(packet.links[0])
    if (name === 'negative_dropped') packet.dropped = -1
    if (name === 'boolean_dropped') packet.dropped = true
    assert.equal(invalidLinks(packet), true, name)
  }
  acknowledgeExecutionLinks(executionLinksSnapshot())
  runWithExecution({}, () => undefined)
  const first = executionLinksSnapshot()
  runWithExecution({}, () => undefined)
  acknowledgeExecutionLinks(first)
  assert.equal((executionLinksSnapshot().links as unknown[]).length, 1)
  for (let i = 0; i < 201; i++) runWithExecution({}, () => undefined)
  const capped = executionLinksSnapshot()
  assert.equal((capped.links as unknown[]).length, 200)
  assert.equal(capped.dropped, 2)
  acknowledgeExecutionLinks(capped)
  assert.deepEqual(executionLinksSnapshot(), { schema_version: 1, links: [], dropped: 0 })
})

test('provider latency telemetry matches the shared Python/Node scenario', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../netgreener_contracts/fixtures/provider_latency_v1.json', import.meta.url), 'utf8'))
  for (const duration of [fixture.baseline_ms, fixture.slow_ms, 0]) {
    const aggregator = new ExternalApiAggregator()
    for (let i = 0; i < fixture.calls; i++) aggregator.record({ host: fixture.host, durationMs: duration })
    assert.equal(aggregator.buildV0()!.providers[0].duration_ms_avg, duration)
  }
})

test('opt-in JavaScript and TypeScript callsites contain relative locations only', async () => {
  const previous = { ...process.env }
  try {
    acknowledgeExecutionLinks(executionLinksSnapshot())
    process.env.NETGREENER_PROJECT_DIR = fileURLToPath(new URL('../../../netgreener_contracts/fixtures/', import.meta.url))
    process.env.NETGREENER_GIT_SHA = 'a'.repeat(40)
    const javascript = await import(new URL('../../../netgreener_contracts/fixtures/callsite_app.mjs', import.meta.url).href)
    delete process.env.NETGREENER_CAPTURE_CALLSITES
    javascript.invoke(newExecutionContext)
    assert.deepEqual(executionLinksSnapshot().links, [])
    process.env.NETGREENER_CAPTURE_CALLSITES = '1'
    // Keep the original .ts URL in stack frames even on Node versions without native TS support.
    if (!process.features.typescript) register('../../scripts/p0a-source-loader.mjs', import.meta.url)
    const typescript = await import(new URL('../../../netgreener_contracts/fixtures/callsite_app.ts', import.meta.url).href)
    for (const [app, path] of [[javascript, 'callsite_app.mjs'], [typescript, 'callsite_app.ts']] as const) {
      acknowledgeExecutionLinks(executionLinksSnapshot())
      const context = app.invoke(newExecutionContext)
      const row = (executionLinksSnapshot().links as Array<{ execution_context: ExecutionContext; callsite: Record<string, unknown> }>)[0]
      assert.equal(row.callsite.path, path)
      assert.equal(row.callsite.line, 2)
      assert.deepEqual(row.execution_context, context)
      assert.deepEqual(Object.keys(row.callsite).sort(), ['function', 'line', 'method', 'path', 'source_revision'])
    }
  } finally { process.env = previous; acknowledgeExecutionLinks(executionLinksSnapshot()) }
})

test('validated TypeScript source maps match source content; stale and missing content fail closed', async () => {
  const old = { ...process.env }, prepare = Error.prepareStackTrace, limit = Error.stackTraceLimit
  try {
    process.env.NETGREENER_CAPTURE_CALLSITES = '1'
    process.env.NETGREENER_GIT_SHA = 'a'.repeat(40)
    process.env.NETGREENER_PROJECT_DIR = fileURLToPath(new URL('../../../netgreener_contracts/fixtures/', import.meta.url))
    for (const kind of ['valid', 'stale', 'missing', 'outside']) {
      acknowledgeExecutionLinks(executionLinksSnapshot())
      const fixture = await import(new URL(`../../../netgreener_contracts/fixtures/callsite_map_${kind}.mjs`, import.meta.url).href)
      fixture.mappedInvoke(newExecutionContext)
      const links = executionLinksSnapshot().links as Array<{ callsite?: { path: string; line: number; method: string } }>
      if (!process.sourceMapsEnabled) {
        assert.equal(links[0]?.callsite?.path, `callsite_map_${kind}.mjs`)
        assert.equal(links[0]?.callsite?.method, 'runtime_stack')
        continue
      }
      if (kind === 'valid') {
        assert.equal(links[0]?.callsite?.path, 'callsite_map_original.ts')
        assert.equal(links[0]?.callsite?.line, 2)
        assert.equal(links[0]?.callsite?.method, 'runtime_source_map')
      } else assert.deepEqual(links, [])
      assert.equal(Error.prepareStackTrace, prepare)
      assert.equal(Error.stackTraceLimit, limit)
    }
  } finally { process.env = old; acknowledgeExecutionLinks(executionLinksSnapshot()) }
})
