import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { configureAgentMonitoring, runAgentExecution, pendingAgentConsumption, recordAgentOperation, agentCarrier, AGENT_CARRIER_KEY, flushAgentConsumption } from '../agentConsumption.js'
import { currentExecutionContext, newExecutionContext, EXECUTION_CARRIER_KEY, executionCarrier } from '../requestContext.js'
import { StreamUsageMeter } from '../externalApiMeter.js'
import { netgreenerBullMqProcessor } from '../bullmq.js'
import { _resetRuntimeForTests } from '../runtime.js'

test('concurrent agents, same-agent invocations, late streams and worker continuation', async () => {
  const path = resolve('..', '.agent-consumption-validation', randomUUID(), 'node.jsonl')
  mkdirSync(resolve(path, '..'), { recursive: true })
  configureAgentMonitoring(path)
  let carrier: Record<string, unknown> | null = null
  let execution: unknown
  const ids: string[] = []
  await Promise.all(['alpha', 'alpha', 'beta'].map(agentId => runAgentExecution({ agentId }, async () => {
    ids.push(currentExecutionContext()!.execution_id)
    await Promise.resolve()
    for (let i = 0; i < 75; i++) {
      const ctx = newExecutionContext()
      const meter = new StreamUsageMeter({ host: 'api.openai.com', url: 'https://api.openai.com/v1/responses',
        start: performance.now(), error: false, serviceUnit: null, tenantId: null, executionContext: ctx })
      meter.feed('data: {"usage":{"input_tokens":2,"output_tokens":1}}\n\n')
      meter.finish(); meter.finish()
    }
    carrier = agentCarrier(); execution = executionCarrier()
  })))
  assert.equal(new Set(ids).size, 3)
  let batch = pendingAgentConsumption()
  let calls = batch.events.filter(e => e.kind === 'api')
  assert.equal(calls.length, 225)
  assert.equal(calls.reduce((sum, e) => sum + e.input_tokens!, 0), 450)
  assert.equal(currentExecutionContext(), null)
  process.env.NETGREENER_SERVICE_RUNTIME = '1'
  process.env.NETGREENER_RUNTIME_DRY_RUN = '1'
  process.env.NETGREENER_PROJECT_ID = '42'
  process.env.NETGREENER_TOKEN = 'fixture'
  _resetRuntimeForTests()
  configureAgentMonitoring(path + '.worker')
  const wrapped = netgreenerBullMqProcessor(async () => {
    const ctx = newExecutionContext()
    recordAgentOperation({ operationId: ctx.step_id, context: ctx, provider: 'openai', inputTokens: 3, outputTokens: 1 })
  }, { executionPropagation: true })
  await wrapped({ id: 'fixture', data: { [AGENT_CARRIER_KEY]: carrier, [EXECUTION_CARRIER_KEY]: execution } })
  calls = pendingAgentConsumption().events.filter(e => e.kind === 'api')
  assert.equal(calls.at(-1)!.execution_id, (carrier as unknown as { execution_id: string }).execution_id)
  assert.equal(calls.at(-1)!.agent_id, (carrier as unknown as { agent_id: string }).agent_id)
  _resetRuntimeForTests()
  await assert.rejects(flushAgentConsumption(async () => { throw new Error('offline') }, 42))
  assert.ok(pendingAgentConsumption().events.length > 0)
  await flushAgentConsumption(async (_path, body) => ({ accepted: (body as { events: unknown[] }).events.length }), 42)
  assert.equal(pendingAgentConsumption().events.length, 0)
  assert.ok(readFileSync(path, 'utf8').includes('alpha'))
  for (const name of ['NETGREENER_AGENT_JOURNAL', 'NETGREENER_SERVICE_RUNTIME', 'NETGREENER_RUNTIME_DRY_RUN', 'NETGREENER_PROJECT_ID', 'NETGREENER_TOKEN']) delete process.env[name]
})
