/** Functional local-API experiment, not a sustained-load or production benchmark.
 * Run with the source loader against the isolated API supplied by the Python test.
 * Source identity is a controlled fixture value; clean Git stamping has separate tests.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { buildResourceAnalyzeResultFromPaths, resourceFindingsForUpload } from '../src/analyze/buildResourceFindings.ts'
import { NetGreenerClient } from '../src/sdk/client.ts'
import { FindingScopeMeter, runWithExecution, executionCarrier, executionLinksSnapshot, acknowledgeExecutionLinks,
  findingMeasurementsSnapshot, acknowledgeFindingMeasurements } from '../src/requestContext.ts'
import { installOutboundInstrumentation, getExternalAggregator, _awaitPendingUsageParses,
  _resetOutboundInstrumentationForTests } from '../src/externalApiMeter.ts'
import { netgreenerBullMqProcessor, getBullMqRuntime } from '../src/bullmq.ts'

const apiUrl = process.env.NG_TEST_URL
assert.equal(new URL(apiUrl).hostname, '127.0.0.1', 'This experiment requires an isolated local API')
assert.ok(process.env.NG_TEST_API_NONCE, 'Run only through the isolated Python test fixture')
const networkFetch = globalThis.fetch
const projectId = Number(process.env.NG_TEST_PROJECT)
const headers = { Authorization: `Bearer ${process.env.NG_TEST_TOKEN}`, 'X-Organization-ID': process.env.NG_TEST_ORG,
  'Content-Type': 'application/json' }
const client = new NetGreenerClient({ baseUrl: `${apiUrl}/api/v1`, token: process.env.NG_TEST_TOKEN,
  orgId: Number(process.env.NG_TEST_ORG), environment: 'dev', fetchImpl: networkFetch })
async function request(path, body, method = body ? 'POST' : 'GET') {
  const response = await networkFetch(`${apiUrl}/api/v1${path}`, { method, headers,
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) })
  assert.ok(response.ok, `Local API ${path}: HTTP ${response.status} ${await response.clone().text()}`)
  assert.equal(response.headers.get('x-netgreener-local-test'), process.env.NG_TEST_API_NONCE,
    'API must be the isolated test fixture with paid provider execution disabled')
  return response.json()
}
await request(`/projects/${projectId}`)
const fixtureRoot = fileURLToPath(new URL('../../netgreener_contracts/fixtures/', import.meta.url))
const revision = 'a'.repeat(40), workload = 'b'.repeat(64)
let delayMs = 5, received = 0, retryFailures = false
const attempts = new Map()
const provider = createServer((req, res) => {
  received++
  const key = new URL(req.url, 'http://local').searchParams.get('scope')
  const attempt = (attempts.get(key) ?? 0) + 1
  attempts.set(key, attempt)
  const status = retryFailures && attempt < 3 ? 503 : 200
  setTimeout(() => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({
    model: 'gpt-4o-mini', usage: { prompt_tokens: 7, completion_tokens: 3 },
  })) }, delayMs)
})
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve))
const localProvider = `http://127.0.0.1:${provider.address().port}`
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  assert.equal(url.hostname, 'api.openai.com', 'Instrumented workload must only target the local provider stub')
  return networkFetch(`${localProvider}${url.pathname}${url.search}`, init)
}
Object.assign(process.env, { NETGREENER_CAPTURE_CALLSITES: '1', NETGREENER_PROJECT_DIR: fixtureRoot,
  NETGREENER_GIT_SHA: revision, NETGREENER_SERVICE_RUNTIME: '1', NETGREENER_TOKEN: 'local-functional-test',
  NETGREENER_PROJECT_ID: String(projectId), NETGREENER_RUNTIME_DRY_RUN: '1' })
installOutboundInstrumentation()
const summaries = []
try {
  // Warm only the local transport; these calls are outside monitored scopes.
  await networkFetch(localProvider)
  for (const extension of ['mjs', 'ts']) {
    const path = `finding_runtime_app.${extension}`
    const app = await import(new URL(path, new URL('../../netgreener_contracts/fixtures/', import.meta.url)))
    const result = buildResourceAnalyzeResultFromPaths(fixtureRoot, [path], { projectId: String(projectId) })
    result.source_revision = revision
    assert.equal(result.findings.length, 1, 'Fixture needs an unambiguous source candidate')
    assert.equal((await client.postFindingsBatch(resourceFindingsForUpload(result), { projectId })).success, true)
    const finding = (await client.getProjectFindings(projectId)).find(row => row.file_path === path)
    assert.ok(finding)
    const evidencePath = `/findings/${finding.finding_id}/runtime-evidence`
    assert.equal((await request(evidencePath)).verification, null)
    const target = { source_revision: revision, scope_id: `invoke:${extension}`, workload_id: workload }
    await request(`/findings/${finding.finding_id}`, { suggestions: { runtime_target_v1: target } }, 'PUT')
    const meter = new FindingScopeMeter({ finding_id: finding.finding_id, ...target })
    const worker = netgreenerBullMqProcessor(job => app.invoke(job.data.url,
      (...args) => job.data.operation.attempt(() => fetch(...args)), job.data.redundant), { executionPropagation: true })
    const phases = []
    for (const [name, delay] of [['baseline', 5], ['regression', 100], ['redundant', 100], ['recovery', 5]]) {
      const executionIds = [randomUUID().replace(/-/g, ''), randomUUID().replace(/-/g, '')]
      delayMs = delay
      retryFailures = name === 'regression'
      const expectedCalls = retryFailures || name === 'redundant' ? 30 : 10
      getExternalAggregator().clear()
      acknowledgeExecutionLinks(executionLinksSnapshot())
      const start = new Date().toISOString()
      await Promise.all(executionIds.map((executionId, agent) => runWithExecution({ executionId }, async () => {
        for (let i = 0; i < 5; i++) await meter.measure(() => {
          const url = `https://api.openai.com/v1/responses?scope=${randomUUID()}`
          const operation = meter.operation('retry_on_failure'), redundant = name === 'redundant'
          return agent === 0 ? app.invoke(url, (...args) => operation.attempt(() => fetch(...args)), redundant)
            : worker({ id: `${extension}-${name}-${i}`, name: 'local-verification', data: { url, operation, redundant, 'netgreener/execution_v1': executionCarrier() } })
        })
      })))
      await _awaitPendingUsageParses()
      const measurements = findingMeasurementsSnapshot(), links = executionLinksSnapshot()
      const external = getExternalAggregator().buildV0()
      assert.equal(external.providers[0].calls, expectedCalls)
      assert.equal(external.providers[0].errors, retryFailures ? 20 : 0)
      const calls = external.execution_calls_v1.calls
      assert.equal(calls.length, expectedCalls)
      for (const id of executionIds) assert.equal(calls.filter(row => row.execution_context.execution_id === id).length, expectedCalls / 2)
      assert.equal(external.by_service_unit['task:local-verification'].calls, expectedCalls / 2)
      const apiLinks = links.links.filter(row => calls.some(call => call.execution_context.step_id === row.execution_context.step_id))
      assert.ok(apiLinks.every(row => row.callsite?.path === path))
      assert.equal(apiLinks.length, expectedCalls)
      const run = await client.postRunSession({ project_id: projectId, start_time: start, end_time: new Date().toISOString(),
        session_metadata: { run_context: { git_sha: revision, deploy_environment: 'local-functional-test' },
          workload_context_v1: { schema_version: 1, workload_fingerprint: workload, configuration_fingerprint: 'c'.repeat(64),
            hardware_fingerprint: 'd'.repeat(64), dependency_fingerprint: 'e'.repeat(64) },
          finding_measurements_v1: measurements, execution_links_v1: links, external_api_v0: external } })
      acknowledgeFindingMeasurements(measurements)
      acknowledgeExecutionLinks(links)
      if (name === 'baseline') meter.target.baseline_run_id = run.run_id
      const evidence = await request(evidencePath)
      assert.equal(evidence.verification.status, ['regression', 'redundant'].includes(name) ? 'supported' : 'inconclusive')
      assert.equal(evidence.verification.optimization_eligible, name === 'redundant')
      assert.equal(evidence.behavior_verification.status, name === 'redundant' ? 'issue_supported' : 'behavior_observed')
      const gate = await networkFetch(`${apiUrl}/api/v1/optimize/function`, { method: 'POST', headers,
        body: JSON.stringify({ project_id: projectId, finding_id: finding.finding_id, file_path: path,
          function_code: 'async function invoke(url) { return fetch(url); }', issue_type: finding.issue_type, force: true }) })
      assert.equal(gate.status, name === 'redundant' ? 418 : 409, 'Necessary retries must not pass the issue-specific gate')
      assert.equal(evidence.verifies_improvement, false)
      assert.equal(evidence.operations.current.link_basis, 'explicit_scope_ancestry')
      assert.equal(evidence.operations.current.operations.length, expectedCalls)
      assert.ok(evidence.operations.current.operations.every(row => row.label.includes('openai')))
      if (name === 'redundant') {
        // A same-source rescan keeps proof; a changed source revokes it immediately.
        assert.equal((await client.postFindingsBatch(resourceFindingsForUpload(result), { projectId })).success, true)
        assert.equal((await request(evidencePath)).verification.optimization_eligible, true)
        result.source_revision = 'f'.repeat(40)
        await client.postFindingsBatch(resourceFindingsForUpload(result), { projectId })
        assert.equal((await request(evidencePath)).verification.optimization_eligible, false)
        // Late measurements for the old code must not restore confirmation.
        await client.postRunSession({ project_id: projectId, start_time: start, end_time: run.end_time,
          session_metadata: { run_context: { git_sha: revision, deploy_environment: 'local-functional-test' },
            finding_measurements_v1: measurements } })
        assert.equal((await request(evidencePath)).verification.optimization_eligible, false)
        // Explicitly restore the controlled fixture target to exercise recovery next.
        result.source_revision = revision
        await client.postFindingsBatch(resourceFindingsForUpload(result), { projectId })
        await request(`/findings/${finding.finding_id}`, { suggestions: { runtime_target_v1: target } }, 'PUT')
      }
      phases.push({ name, run_id: run.run_id, status: evidence.verification.status, calls: calls.length,
        behavior_status: evidence.behavior_verification.status,
        worker_calls: expectedCalls / 2, operations: evidence.operations.current.operations.length })
    }
    // Same-source rescans preserve server proof; another version invalidates it.
    assert.equal((await client.postFindingsBatch(resourceFindingsForUpload(result), { projectId })).success, true)
    result.source_revision = 'f'.repeat(40)
    assert.equal((await client.postFindingsBatch(resourceFindingsForUpload(result), { projectId })).success, true)
    const changed = await request(evidencePath)
    assert.equal(changed.verification.optimization_eligible, false)
    assert.equal(changed.callsite_attribution, null)
    summaries.push({ language: extension === 'ts' ? 'typescript' : 'javascript', finding_id: finding.finding_id, phases,
      source_change_invalidated: true })
  }
  console.log(JSON.stringify({ summaries, local_provider_requests: received, paid_provider_requests: 0 }))
} finally {
  getBullMqRuntime().stop()
  _resetOutboundInstrumentationForTests()
  globalThis.fetch = networkFetch
  await new Promise(resolve => provider.close(resolve))
}
