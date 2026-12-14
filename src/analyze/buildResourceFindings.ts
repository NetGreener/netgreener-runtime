/**
 * Orchestrate resource-candidate emission from in-memory sources or disk.
 * Prefer TypeScript AST when available; heuristics otherwise.
 * Additive Analyze path — never touches RunSession upload.
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  collectDeclaredExternalApis,
  dependencyMapFromPackageJson,
  type DeclaredExternalApiEntry,
} from './declaredExternalApis.js'
import { collectPreferAstHits } from './preferAstDetectors.js'
import {
  buildServiceManifestFromPaths,
  listCandidateSourceFiles,
  type ListCandidateSourceFilesOptions,
} from './projectScan.js'
import {
  toResourceFindingCandidate,
  type ResourceCandidateHit,
  type ResourceFindingCandidateV1,
} from './resourceFindingCandidate.js'
import { attachServiceUnitsToFindings, type ServiceManifestV0 } from './serviceDiscovery.js'
import { filterValidResourceFindings } from './validateResourceFinding.js'
import { isTypescriptAnalyzeAvailable } from './loadTypescript.js'
import { stampAnalysisSnapshot } from '../sdk/analysisUpload.js'

export type BuildResourceFindingsOptions = ListCandidateSourceFilesOptions & {
  projectId?: string
  /** Max candidate findings to return (default 50). */
  maxFindings?: number
  /** Optional human progress; does not alter the JSON result. */
  onProgress?: (message: string) => void
}

export type ResourceAnalyzeResultV0 = {
  source_revision?: string
  schema: 'resource_analyze_result_v0'
  contract_status: 'mp4_scaffold'
  project_id: string
  manifest: ServiceManifestV0
  findings: ResourceFindingCandidateV1[]
  /** Python analyze twin — catalog seed when uploaded via findings/batch. */
  declared_external_apis: DeclaredExternalApiEntry[]
  stats: {
    files_scanned: number
    findings: number
    by_mechanism: Record<string, number>
    declared_external_apis: number
  }
  notes: string[]
}

/** Project local IR into the existing server contract; server assigns IDs and evidence. */
export function resourceFindingsForUpload(result: ResourceAnalyzeResultV0): Record<string, unknown>[] {
  const projectId = Number(result.project_id)
  if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new Error('Upload requires a positive numeric project ID.')
  return result.findings.map(finding => {
    const location = finding.scope.source_locations[0]
    if (!location) throw new Error('Upload requires a source location.')
    const category = finding.primary_domain === 'compute.cpu' ? 'cpu'
      : finding.primary_domain === 'compute.gpu' || finding.primary_domain === 'memory.gpu' ? 'gpu'
        : finding.primary_domain === 'memory.host' ? 'ram' : 'io'
    return {
      project_id: projectId, file_path: location.path,
      line_start: location.start_line, line_end: location.end_line,
      issue_type: finding.mechanism_id, severity: 'medium', optimization_category: category,
      resource_impact: [finding.primary_domain], description: finding.title,
      recommendation: finding.optimization?.summary,
      requires_benchmark: true, confidence: 0.5,
      detection_source: finding.lineage.detector_id === 'js.llm.resource_review' ? 'llm' : 'rule_based',
      suggestions: {
        analysis_source: 'node_analyze_local',
        evidence_state: 'candidate', impact_status: 'unmeasured',
        resource_finding_id: finding.finding_id, primary_domain: finding.primary_domain,
        scope: finding.scope, lineage: finding.lineage,
        ...(result.source_revision ? { source_revision: result.source_revision } : {}),
      },
    }
  })
}

function readProjectDependencyMap(projectDir: string): Record<string, string> | null {
  try {
    const raw = readFileSync(join(projectDir, 'package.json'), { encoding: 'utf8' })
    return dependencyMapFromPackageJson(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

function collectHitsFromSources(sources: Record<string, string>, onProgress?: (message: string) => void): ResourceCandidateHit[] {
  const hits: ResourceCandidateHit[] = []
  const entries = Object.entries(sources)
  for (const [index, [rel, source]] of entries.entries()) {
    if (index === 0 || (index + 1) % 25 === 0 || index === entries.length - 1) {
      onProgress?.(`Static checks ${index + 1}/${entries.length}: ${rel}`)
    }
    hits.push(...collectPreferAstHits(source, rel))
  }
  return hits
}

/**
 * Build admitted ``resource_finding_v1`` candidates from path→source map.
 */
export function buildResourceFindingsFromSources(
  sources: Record<string, string>,
  opts: BuildResourceFindingsOptions = {},
): ResourceFindingCandidateV1[] {
  const maxFindings = Math.max(1, opts.maxFindings ?? 50)
  const projectId = opts.projectId ?? 'local'
  const out: ResourceFindingCandidateV1[] = []
  for (const hit of collectHitsFromSources(sources, opts.onProgress)) {
    const finding = toResourceFindingCandidate(hit, projectId)
    if (!finding) continue
    out.push(finding)
    if (out.length >= maxFindings) break
  }
  return filterValidResourceFindings(out)
}

/**
 * Walk project (or explicit paths), emit candidates + service manifest together.
 */
export function buildResourceAnalyzeResultFromPaths(
  projectDir: string,
  relPaths?: Iterable<string> | null,
  opts: BuildResourceFindingsOptions = {},
): ResourceAnalyzeResultV0 {
  const projectId = opts.projectId ?? 'local'
  const maxFileBytes = Math.max(1024, opts.maxFileBytes ?? 512 * 1024)
  const paths = relPaths
    ? [...relPaths].filter(Boolean).map((p) => String(p).replace(/\\/g, '/'))
    : listCandidateSourceFiles(projectDir, opts)

  const sources: Record<string, string> = {}
  for (const rel of paths) {
    try {
      const abs = join(projectDir, rel)
      const st = statSync(abs)
      if (!st.isFile() || st.size > maxFileBytes) continue
      sources[rel.replace(/\\/g, '/')] = readFileSync(abs, { encoding: 'utf8' })
    } catch {
      continue
    }
  }

  opts.onProgress?.(`Building service map for ${Object.keys(sources).length} files ...`)
  const manifest = buildServiceManifestFromPaths(projectDir, Object.keys(sources), opts)
  const findings = attachServiceUnitsToFindings(
    buildResourceFindingsFromSources(sources, opts),
    manifest,
  )
  const by_mechanism: Record<string, number> = {}
  for (const f of findings) {
    by_mechanism[f.mechanism_id] = (by_mechanism[f.mechanism_id] || 0) + 1
  }

  const declared_external_apis = collectDeclaredExternalApis({
    sources,
    packageDependencies: readProjectDependencyMap(projectDir),
  })
  const snapshot = stampAnalysisSnapshot(Object.entries(sources).map(([path, source]) => ({ path, features: { _source_code: source } })), projectDir)
  const revisions = new Set(snapshot.map(row => (row.features as Record<string, unknown>).source_revision))
  const sourceRevision = snapshot.length && revisions.size === 1 && typeof [...revisions][0] === 'string' ? [...revisions][0] as string : undefined

  return {
    schema: 'resource_analyze_result_v0',
    ...(sourceRevision ? { source_revision: sourceRevision } : {}),
    contract_status: 'mp4_scaffold',
    project_id: projectId,
    manifest,
    findings,
    declared_external_apis,
    stats: {
      files_scanned: Object.keys(sources).length,
      findings: findings.length,
      by_mechanism,
      declared_external_apis: declared_external_apis.length,
    },
    notes: [
      'Syntax-aware static checks require TypeScript; missing parser or parse errors fail the scan instead of producing heuristic findings',
      'Stable mechanism_id/evidence_state aligned to resource_finding_v1 + RD0 disposition',
      'Does not modify RunSession upload, CLI, or VSCE wiring',
      'declared_external_apis: package.json + static import/require (Python twin); explicit Analyze CLI --upload seeds the catalog via SDK findings/batch',
      'Detectors: retry_amplification, external_api_overconsumption, unbounded_parallelism, polling_or_idle_work, repeated_work, process_or_runtime_churn (subprocess + model_load), memory_retention_or_materialization, per_item_instead_of_batch (nested lookup + inference_inside_loop)',
      `typescript AST available=${isTypescriptAnalyzeAvailable()}`,
      'Candidates are fail-closed filtered through vendored resource_finding_v1 JSON Schema (Ajv)',
      'Guidance is optimization.summary (schema-legal); Next App Router / Pages API fill service_manifest endpoints',
      'Skipped RD0 context-only: http_call_without_timeout; skipped low-energy print_in_loop; skipped ML-only excess_training_work / accelerator_underutilization',
    ],
  }
}
