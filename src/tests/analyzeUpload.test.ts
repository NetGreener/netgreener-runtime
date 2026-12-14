import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildResourceAnalyzeResultFromPaths, buildResourceFindingsFromSources, resourceFindingsForUpload } from '../analyze/buildResourceFindings.js'
import { runAnalyzeCli } from '../analyze/cli.js'

const root = fileURLToPath(new URL('../../fixtures/analyze-sample', import.meta.url))
const source = 'export async function retry(url) { for(let i=0;i<3;i++){ const r=await fetch(url); if(r.ok)return r; } }'

for (const language of ['js', 'ts']) {
  test(`${language} upload preserves local provenance and leaves confirmation to runtime`, () => {
    const result = buildResourceAnalyzeResultFromPaths(root, [], { projectId: '42' })
    result.findings = buildResourceFindingsFromSources({ [`retry.${language}`]: source }, { projectId: '42' })
    result.source_revision = 'a'.repeat(40)
    assert.ok(result.findings.length)
    const findings = resourceFindingsForUpload(result)
    assert.equal(findings.length, result.findings.length)
    const row = findings[0]!
    assert.equal(row.project_id, 42)
    assert.equal(row.file_path, `retry.${language}`)
    assert.equal(row.requires_benchmark, true)
    assert.equal(row.patch, undefined)
    const suggestions = row.suggestions as Record<string, unknown>
    assert.equal(suggestions.source_revision, 'a'.repeat(40))
    assert.deepEqual(suggestions.lineage, result.findings[0]!.lineage)
    assert.equal(suggestions.evidence_state, 'candidate')
    assert.equal(suggestions.runtime_verification_v1, undefined)
  })
}

async function run(args: string[], responseSuccess = true) {
  const requests: Array<{ url: string; body: any }> = []
  let stdout = '', stderr = ''
  const code = await runAnalyzeCli([root, '--quiet', '--project-id', '42', ...args], {
    env: { NETGREENER_TOKEN: 'test', NETGREENER_API_URL: 'http://127.0.0.1:1234', NETGREENER_ORG_ID: '7' },
    configDir: root,
    stdout: { write: text => { stdout += text } }, stderr: { write: text => { stderr += text } },
    fetchImpl: async (input, init) => {
      const url = String(input)
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      if (url.endsWith('/projects/42')) return new Response(JSON.stringify({ project_id: 42 }))
      if (url.endsWith('/findings/batch')) return new Response(JSON.stringify({ success: responseSuccess, message: 'test batch response' }))
      throw new Error(`Unexpected network request: ${url}`)
    },
  })
  return { requests, code, stdout, stderr }
}

test('explicit upload reuses SDK batch, is additive, and does not enable LLM', async () => {
  const result = await run(['--upload'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.requests.length, 2)
  const batch = result.requests[1]!.body
  assert.ok(batch.findings.length)
  assert.equal(batch.replace_existing, undefined)
  assert.equal(batch.project_id, 42)
  assert.equal(JSON.parse(result.stdout).upload.success, true)
})

test('local-only analysis makes no network calls', async () => {
  const result = await run(['--no-upload', '--no-llm'])
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.requests.length, 0)
  assert.equal(JSON.parse(result.stdout).upload, undefined)
})

test('partial or rejected upload fails the CLI', async () => {
  const result = await run(['--upload'], false)
  assert.equal(result.code, 2)
  assert.match(result.stderr, /Finding upload incomplete/)
})
