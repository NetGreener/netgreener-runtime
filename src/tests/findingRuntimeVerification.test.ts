import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { FindingScopeMeter, findingMeasurementsSnapshot, acknowledgeFindingMeasurements, runWithExecution, currentExecutionContext, newExecutionContext, executionCarrier } from '../requestContext.js'
import { ExternalApiAggregator } from '../externalApiMeter.js'
import { runWithTenantContext } from '../tenantContext.js'
import { createLocalJsTsOptimizerProvider } from '../optimize/provider.js'

test('declared API operations preserve sequential attempt identity and acknowledge completed scopes only', async () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../netgreener_contracts/fixtures/api_behavior_v1.json', import.meta.url), 'utf8'))
  const meter = new FindingScopeMeter({ finding_id: 911, source_revision: 'a'.repeat(40), scope_id: 'retry:1', workload_id: 'b'.repeat(64) })
  for (const scenario of fixture.cases) await runWithExecution({}, () => meter.measure(async () => {
    const operation = meter.operation(scenario.expectation)
    for (const _error of scenario.errors) await operation.attempt(async () => { await Promise.resolve(); newExecutionContext() })
  }))
  const snapshot = findingMeasurementsSnapshot()
  const row = (snapshot.measurements as any[]).find(value => value.finding_id === 911)
  assert.equal(row.api_attempts.length, fixture.cases.reduce((n: number, scenario: any) => n + scenario.errors.length, 0))
  const groups = new Map<string, any[]>()
  for (const attempt of row.api_attempts) groups.set(attempt.operation_group_id, [...(groups.get(attempt.operation_group_id) ?? []), attempt])
  for (const attempts of groups.values()) {
    assert.equal(attempts[0].previous_attempt_step_id, null)
    for (let i = 1; i < attempts.length; i++) assert.equal(attempts[i].previous_attempt_step_id, attempts[i - 1].step_id)
  }
  acknowledgeFindingMeasurements(snapshot)
  assert.equal((findingMeasurementsSnapshot().measurements as any[]).some(value => value.finding_id === 911), false)
})

test('acknowledging a completed scope retains an overlapping unfinished operation', async () => {
  const meter = new FindingScopeMeter({ finding_id: 912, source_revision: 'a'.repeat(40), scope_id: 'retry:2', workload_id: 'b'.repeat(64) })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const pending = runWithExecution({}, () => meter.measure(async () => {
    const operation = meter.operation('retry_on_failure')
    await operation.attempt(async () => undefined)
    await held
    await operation.attempt(async () => undefined)
  }))
  await runWithExecution({}, () => meter.measure(() => meter.operation('single_call').attempt(() => undefined)))
  const first = findingMeasurementsSnapshot()
  const row = (first.measurements as any[]).find(value => value.finding_id === 912)
  assert.equal(row.api_attempts.length, 1)
  acknowledgeFindingMeasurements(first)
  release(); await pending
  const last = findingMeasurementsSnapshot()
  assert.equal((last.measurements as any[]).find(value => value.finding_id === 912).api_attempts.length, 2)
  acknowledgeFindingMeasurements(last)
})

test('scope meter captures direct durations, acknowledges windows and reports truncation', async () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../netgreener_contracts/fixtures/finding_runtime_verification_v1.json', import.meta.url), 'utf8'))
  const meter = new FindingScopeMeter({ finding_id: 718, ...fixture.target })
  for (let i = 0; i < 5; i++) await meter.measure(async () => Promise.resolve())
  const snapshot = findingMeasurementsSnapshot()
  const rows = snapshot.measurements as Array<{ finding_id: number; samples_ms: number[]; complete: boolean; errors: number }>
  assert.equal(rows[0].samples_ms.length, 5)
  assert.equal(rows[0].complete, true)
  acknowledgeFindingMeasurements(snapshot)
  assert.deepEqual(findingMeasurementsSnapshot().measurements, [])
  assert.throws(() => meter.measure(() => { throw new Error('fixture') }))
  for (let i = 0; i < 201; i++) meter.measure(() => undefined)
  const final = (findingMeasurementsSnapshot().measurements as typeof rows)[0]
  assert.equal(final.samples_ms.length, 200)
  assert.equal(final.complete, false)
  assert.equal(final.errors, 1)
})

test('local static resource candidate cannot produce an optimization patch', () => {
  const candidate = { evidence_state: 'candidate', finding_id: 'local', mechanism_id: 'repeated_work' }
  const result = createLocalJsTsOptimizerProvider().proposeFromFindings([candidate as never], { projectDir: '.', projectId: 'local' })
  assert.deepEqual(result.proposals, [])
  assert.equal(result.stats.auto_apply_safe, 0)
})

test('concurrent finding scopes isolate API operations and propagate worker carriers', async () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../netgreener_contracts/fixtures/finding_runtime_verification_v1.json', import.meta.url), 'utf8'))
  const spec = fixture.operation_case
  const aggregator = new ExternalApiAggregator()
  await Promise.all([81, 82].map(fid => runWithTenantContext({ tenantId: `tenant-${fid}`, tenantSource: 'manual' }, () =>
    runWithExecution({ executionId: (fid === 81 ? 'a' : 'b').repeat(32) }, async () => {
      const meter = new FindingScopeMeter({ finding_id: fid, ...fixture.target })
      await meter.measure(async () => {
        const scope = currentExecutionContext()!
        const carrier = executionCarrier()
        await Promise.resolve()
        for (let i = 0; i < spec.calls_per_scope; i++) aggregator.record({ host: spec.host, model: spec.model,
          durationMs: spec.duration_ms, inputTokens: spec.input_tokens, outputTokens: spec.output_tokens, executionContext: newExecutionContext() })
        runWithExecution({ carrier, boundary: true }, () => {
          assert.equal(currentExecutionContext()!.execution_id, scope.execution_id)
          assert.equal(currentExecutionContext()!.parent_step_id, scope.step_id)
        })
      })
    }))))
  const snapshot = findingMeasurementsSnapshot()
  const rows = snapshot.measurements as Array<{ finding_id: number; scope_invocations: Array<{ step_id: string; execution_id: string; tenant_id: string }> }>
  const calls = aggregator.buildV0()!.execution_calls_v1!.calls
  for (const row of rows.filter(row => [81, 82].includes(row.finding_id))) {
    const root = row.scope_invocations[0]
    const matched = calls.filter(call => call.execution_context.parent_step_id === root.step_id)
    assert.equal(matched.length, spec.calls_per_scope)
    assert.ok(matched.every(call => call.tenant_id === root.tenant_id && call.execution_context.execution_id === root.execution_id))
  }
  acknowledgeFindingMeasurements(snapshot)
})
