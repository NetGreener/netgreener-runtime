import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ServiceRuntimeAggregator } from '../aggregator.js'
import { loadRuntimeConfig } from '../config.js'
import { _resetRuntimeForTests, NetGreenerRuntime } from '../runtime.js'
import { newRuntimeWindowId } from '../windowId.js'
import { validateRuntimeSessionMetadata } from '../contract/validate.js'
import { DEFAULT_TENANT_RUNTIME_FIELDS } from '../tenantDefaults.js'
import type { ObservationExporter } from '../exporter.js'
import type { RunSessionCreatePayload } from '../uploader.js'
import { getMcpToolLedger } from '../mcpToolMeter.js'
import { recordMeteredTask } from '../taskMeter.js'
import { runWithExecution, executionLinksSnapshot, acknowledgeExecutionLinks } from '../requestContext.js'

test('runtime_window_id matches api_server pattern', () => {
  const id = newRuntimeWindowId()
  assert.match(id, /^rtw_[0-9a-f]{64}$/)
})

test('MCP-only windows report on the shared interval without requiring an endpoint', async () => {
  const sent: RunSessionCreatePayload[] = []
  const runtime = new NetGreenerRuntime({
    config: loadRuntimeConfig({ NETGREENER_SERVICE_RUNTIME: '1', NETGREENER_TOKEN: 'mcp-only', NETGREENER_PROJECT_ID: '1', NETGREENER_RUNTIME_DRY_RUN: '1' }),
    onFlush: (_result, payload) => sent.push(payload),
  })
  const ledger = getMcpToolLedger()
  ledger.clear()
  ledger.finishToolCall(ledger.beginToolCall('test', 'lookup'), { success: true, durationMs: 10 })
  assert.equal((await runtime.flush('periodic'))?.ok, true)
  assert.equal((sent[0].session_metadata?.mcp_tool_v0 as { calls: unknown[] }).calls.length, 1)
  assert.equal(sent[0].session_metadata?.run_context?.reporting_interval_seconds, 60)
  assert.equal(await runtime.flush('periodic'), null)
  assert.equal(validateRuntimeSessionMetadata({ mcp_tool_v0: { schema: 'mcp_tool_v0', calls: [{}] } }).ok, false)
})

test('active task windows preserve resources and count completion exactly once', async () => {
  const sent: RunSessionCreatePayload[] = []
  const runtime = new NetGreenerRuntime({
    config: loadRuntimeConfig({ NETGREENER_SERVICE_RUNTIME: '1', NETGREENER_TOKEN: 'active-task', NETGREENER_PROJECT_ID: '1', NETGREENER_RUNTIME_DRY_RUN: '1' }),
    onFlush: (_result, payload) => sent.push(payload),
  })
  let complete!: () => void
  const pending = recordMeteredTask(runtime, { serviceUnit: 'task:long', tenantId: 'acme', fn: () => new Promise<void>(resolve => { complete = resolve }) })
  try {
    assert.equal((await runtime.flush('periodic'))?.ok, true)
    assert.equal((await runtime.flush('periodic'))?.ok, true)
    complete()
    await pending
    assert.equal((await runtime.flush('shutdown'))?.ok, true)
    const units = sent.flatMap(payload => payload.session_metadata?.service_runtime_v0?.units ?? [])
    assert.equal(units.length, 3)
    assert.equal(units.reduce((total, unit) => total + unit.calls, 0), 1)
    assert.ok(units.every(unit => unit.service_unit === 'task:long'))
    assert.ok(units.every(unit => (unit.peak_rss_kb_max ?? 0) > 0))
    assert.equal(sent[2].session_metadata?.run_context?.reporting_window_kind, 'partial')
  } finally {
    complete()
    await pending
    runtime.stop()
  }
})

test('a started runtime reports process resources without inventing endpoint calls', async () => {
  const sent: RunSessionCreatePayload[] = []
  const runtime = new NetGreenerRuntime({
    config: loadRuntimeConfig({ NETGREENER_SERVICE_RUNTIME: '1', NETGREENER_TOKEN: 'resources-only', NETGREENER_PROJECT_ID: '1', NETGREENER_RUNTIME_DRY_RUN: '1' }),
    onFlush: (_result, payload) => sent.push(payload),
  })
  try {
    runtime.start()
    assert.equal((await runtime.flush('periodic'))?.ok, true)
    const unit = sent[0].session_metadata?.service_runtime_v0?.units[0]
    assert.equal(unit?.service_unit, 'Process resources')
    assert.equal(unit?.calls, 0)
    // An explicit second flush must not fabricate another billable upload.
    assert.equal(await runtime.flush('manual'), null)
    assert.equal(sent.length, 1)
  } finally { runtime.stop() }
})

test('lost ACK retries identical bytes and leaves new observations in a separate window', async () => {
  acknowledgeExecutionLinks(executionLinksSnapshot())
  runWithExecution({ executionId: 'a'.repeat(32) }, () => undefined)
  const sent: RunSessionCreatePayload[] = []
  const exporter: ObservationExporter = {
    mode: 'direct',
    async exportRunSessionWindow(_config, payload) {
      sent.push(structuredClone(payload))
      // Simulate an exporter that mutates its argument, then loses the ACK.
      payload.session_metadata = {}
      if (sent.length === 1) throw new Error('lost ACK')
      return { ok: true, status: 200, body: {}, mode: 'direct', durabilityGrade: 'best_effort_in_process' }
    },
    async exportObservationBatch() { throw new Error('unused') },
  }
  const runtime = new NetGreenerRuntime({
    config: loadRuntimeConfig({
      NETGREENER_SERVICE_RUNTIME: '1', NETGREENER_TOKEN: 'test',
      NETGREENER_PROJECT_ID: '1', NETGREENER_API_URL: 'https://example.invalid/api/v1',
    }),
    exporter,
    onFlush(_result, payload) {
      payload.session_metadata = {}
      throw new Error('observer failed')
    },
  })
  runtime.recordHttp({ method: 'GET', path: '/old', statusCode: 200, durationMs: 5 })
  assert.equal((await runtime.flush())?.ok, false)
  assert.deepEqual(executionLinksSnapshot().links, [])
  runWithExecution({ executionId: 'b'.repeat(32) }, () => undefined)
  runtime.recordHttp({ method: 'GET', path: '/new', statusCode: 200, durationMs: 5 })
  assert.equal((await runtime.flush('shutdown'))?.ok, true)
  assert.deepEqual(sent[1], sent[0])
  assert.equal(((sent[0].session_metadata.execution_links_v1 as { links: Array<{ execution_context: { execution_id: string } }> }).links)[0].execution_context.execution_id, 'a'.repeat(32))
  assert.equal((await runtime.flush())?.ok, true)
  assert.notEqual(sent[2].runtime_window_id, sent[0].runtime_window_id)
  assert.equal(((sent[2].session_metadata.execution_links_v1 as { links: Array<{ execution_context: { execution_id: string } }> }).links)[0].execution_context.execution_id, 'b'.repeat(32))
  const runtimeV0 = sent[2].session_metadata.service_runtime_v0
  assert.equal(runtimeV0?.units.length, 1)
  assert.equal(runtimeV0?.units[0].service_unit, 'GET /new')
  assert.equal(runtimeV0?.units[0].calls, 1)
  assert.equal(await runtime.flush(), null)
})

test('loadRuntimeConfig reads every option from the injected environment', () => {
  const config = loadRuntimeConfig({
    NETGREENER_SERVICE_RUNTIME: 'yes',
    NETGREENER_API_URL: 'https://example.test/api/',
    NETGREENER_TOKEN: 'injected-token',
    NETGREENER_PROJECT_ID: '42',
    NETGREENER_ORG_ID: '7',
    NETGREENER_RUNTIME_FLUSH_MINUTES: '3',
    NETGREENER_RUNTIME_DRY_RUN: 'true',
    NETGREENER_DEPLOY_ENVIRONMENT: 'staging',
    NETGREENER_RELEASE_TAG: 'release-123',
    NETGREENER_ESTIMATE_TDP_WATTS: '95',
  })

  assert.deepEqual(config, {
    enabled: true,
    apiUrl: 'https://example.test/api',
    token: 'injected-token',
    projectId: 42,
    organizationId: 7,
    organizationSlug: null,
    flushIntervalMs: 180_000,
    dryRun: true,
    deployEnvironment: 'staging',
    releaseTag: 'release-123',
    estimateTdpWatts: 95,
    ...DEFAULT_TENANT_RUNTIME_FIELDS,
  })
})

test('loadRuntimeConfig keeps NETGREENER_ORG_SLUG when ORG_ID unset', () => {
  const config = loadRuntimeConfig({
    NETGREENER_SERVICE_RUNTIME: '1',
    NETGREENER_TOKEN: 'tok',
    NETGREENER_PROJECT_ID: '1',
    NETGREENER_ORG_SLUG: 'Acme-Corp',
  })
  assert.equal(config.organizationId, null)
  assert.equal(config.organizationSlug, 'acme-corp')
})

test('aggregator builds valid service_runtime_v0', () => {
  const agg = new ServiceRuntimeAggregator()
  agg.record({ serviceUnit: 'GET /health', durationMs: 10 })
  agg.record({ serviceUnit: 'POST /v1/predict', durationMs: 100, error: true })
  const v0 = agg.buildV0({
    collector: 'express_middleware',
    framework: 'express',
    windowEnergyKwh: 0.001,
    windowSeconds: 60,
  })
  assert.ok(v0)
  assert.equal(v0!.collector, 'express_middleware')
  assert.equal(v0!.units.length, 2)
  const result = validateRuntimeSessionMetadata({ service_runtime_v0: v0 })
  assert.equal(result.ok, true, JSON.stringify(result.issues))
})

test('aggregator preserves unknown energy while containing invalid resource inputs', () => {
  const agg = new ServiceRuntimeAggregator()
  agg.record({ serviceUnit: 'GET /nan', durationMs: Number.NaN })
  agg.record({ serviceUnit: 'GET /infinity', durationMs: Number.POSITIVE_INFINITY })
  agg.record({ serviceUnit: 'GET /negative', durationMs: -50 })
  const v0 = agg.buildV0({
    collector: 'express_middleware',
    framework: 'express',
    windowEnergyKwh: Number.POSITIVE_INFINITY,
    windowSeconds: Number.NaN,
  })

  assert.ok(v0)
  assert.equal(v0.window_seconds, 0)
  assert.equal(v0.allocation_reconciliation_v0?.window_energy_kwh, null)
  for (const unit of v0.units) {
    assert.equal(Number.isFinite(unit.cpu_seconds_total), true)
    assert.equal(unit.energy_kwh, null)
    assert.equal(unit.carbon_g, null)
    assert.equal(Number.isFinite(unit.duration_ms.avg), true)
    assert.equal(Number.isFinite(unit.duration_ms.max), true)
  }
  const result = validateRuntimeSessionMetadata({ service_runtime_v0: v0 })
  assert.equal(result.ok, true, JSON.stringify(result.issues))
})

test('dry-run flush builds uploadable payload without network', async () => {
  _resetRuntimeForTests()
  process.env.NETGREENER_SERVICE_RUNTIME = '1'
  process.env.NETGREENER_TOKEN = 'ngs_test'
  process.env.NETGREENER_PROJECT_ID = '42'
  process.env.NETGREENER_RUNTIME_DRY_RUN = '1'

  const runtime = new NetGreenerRuntime({
    config: loadRuntimeConfig(),
    collector: 'express_middleware',
    framework: 'express',
  })
  runtime.recordHttp({
    method: 'GET',
    path: '/health',
    statusCode: 200,
    durationMs: 12,
    cpuTimeMs: 4,
    peakRssKb: 8192,
  })
  runtime.recordHttp({
    method: 'POST',
    path: '/v1/predict',
    statusCode: 500,
    durationMs: 80,
    cpuTimeMs: 40,
    peakRssKb: 9000,
  })

  const result = await runtime.flush('manual')
  assert.ok(result)
  assert.equal(result!.ok, true)
  if (result && result.ok) {
    assert.equal(result.dryRun, true)
    const payload = result.body as {
      project_id: number
      runtime_window_id: string
      session_metadata: Record<string, unknown>
    }
    assert.equal(payload.project_id, 42)
    assert.match(payload.runtime_window_id, /^rtw_[0-9a-f]{64}$/)
    const metaCheck = validateRuntimeSessionMetadata(payload.session_metadata)
    assert.equal(metaCheck.ok, true, JSON.stringify(metaCheck.issues))
    const provenance = payload.session_metadata.measurement_provenance as {
      capture_v1: { schema_version: number; collector_version: string; measurement_method: string; calculation_version: string }
      cpu_source: string
      memory_source: string
      energy_model: string
      carbon_factor: { source: string; value?: number }
      evidence_grades: { combined_floor_grade: string }
    }
    assert.equal(provenance.cpu_source, 'node_process_cpu_usage')
    assert.equal(provenance.memory_source, 'node_process_memory_rss')
    assert.equal(provenance.energy_model, 'tdp_utilization_estimate')
    assert.equal(provenance.capture_v1.schema_version, 1)
    assert.ok(provenance.capture_v1.collector_version)
    assert.equal(provenance.capture_v1.measurement_method, 'mixed')
    assert.equal(provenance.capture_v1.calculation_version, 'tdp_utilization_v1')
    assert.equal(provenance.carbon_factor.source, 'netgreener_default_grid')
    assert.equal(provenance.carbon_factor.value, 0.276)
    assert.equal(provenance.evidence_grades.combined_floor_grade, 'G1')
  }

  _resetRuntimeForTests()
  delete process.env.NETGREENER_SERVICE_RUNTIME
  delete process.env.NETGREENER_TOKEN
  delete process.env.NETGREENER_PROJECT_ID
  delete process.env.NETGREENER_RUNTIME_DRY_RUN
})

test('failed upload restores aggregator for retry', async () => {
  _resetRuntimeForTests()
  const runtime = new NetGreenerRuntime({
    config: {
      enabled: true,
      apiUrl: 'http://127.0.0.1:9',
      token: 'ngs_test',
      projectId: 1,
      organizationId: null,
      flushIntervalMs: 60_000,
      dryRun: false,
      deployEnvironment: null,
      releaseTag: null,
      estimateTdpWatts: 65,
      ...DEFAULT_TENANT_RUNTIME_FIELDS,
    },
    fetchImpl: async () =>
      new Response(JSON.stringify({ detail: 'nope' }), { status: 500 }),
  })
  runtime.recordHttp({
    method: 'GET',
    path: '/a',
    statusCode: 200,
    durationMs: 5,
  })
  const first = await runtime.flush('manual')
  assert.ok(first && !first.ok)
  // Second flush should still have data (restored after failure).
  const second = await runtime.flush('manual')
  assert.ok(second)
  _resetRuntimeForTests()
})


test('outgoing runtime window automatically identifies application source without release variables', async () => {
  const root = mkdtempSync(join(tmpdir(), 'netgreener-upload-identity-'))
  writeFileSync(join(root, 'app.js'), 'console.log(42)\n')
  const oldCwd = process.cwd()
  const oldEnv = process.env
  const sent: RunSessionCreatePayload[] = []
  try {
    process.chdir(root)
    process.env = {}
    const runtime = new NetGreenerRuntime({
      config: loadRuntimeConfig({ NETGREENER_TOKEN: 'test', NETGREENER_PROJECT_ID: '1', NETGREENER_RUNTIME_DRY_RUN: '1' }),
      onFlush: (_result, payload) => sent.push(payload),
    })
    runtime.recordHttp({ method: 'GET', path: '/items', statusCode: 200, durationMs: 20 })
    assert.equal((await runtime.flush('periodic'))?.ok, true)
    const context = sent[0].session_metadata.run_context!
    assert.equal(context.release_identity_source, 'source_fingerprint')
    assert.match(String(context.release_tag), /^source:[a-f0-9]{16}$/)
  } finally {
    process.env = oldEnv
    process.chdir(oldCwd)
  }
})
