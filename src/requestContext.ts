import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { meteringAllowed } from './runtimeControls.js'
import { getTenantContext } from './tenantContext.js'
import { realpathSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve, isAbsolute, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findSourceMap } from 'node:module'

export const EXECUTION_CARRIER_KEY = 'netgreener/execution_v1'
export const EXECUTION_HEADER = 'x-netgreener-execution-v1'
export type ExecutionContext = Readonly<{
  schema_version: 1
  execution_id: string
  step_id: string
  parent_step_id: string | null
  link_state: 'root' | 'local' | 'propagated' | 'missing' | 'invalid'
}>
export type ExecutionCarrier = Pick<ExecutionContext, 'schema_version' | 'execution_id' | 'step_id'>
const executionStorage = new AsyncLocalStorage<ExecutionContext>()
type Callsite = { path: string; line: number; function: string; source_revision: string; method: 'runtime_stack' | 'runtime_source_map' }
const executionLinks: Array<{ execution_context: ExecutionContext; tenant_id: string | null; callsite?: Callsite }> = []
let executionLinksDropped = 0
const locationPaths = new Map<string, string | null>()

function applicationPath(root: string, revision: string, filename: string): string | null {
  const key = `${root}\0${revision}\0${filename}`
  if (locationPaths.has(key)) return locationPaths.get(key)!
  let result: string | null = null
  try {
    const path = realpathSync(filename.startsWith('file:') ? fileURLToPath(filename) : filename)
    const rel = relative(realpathSync(root), path).replace(/\\/g, '/')
    const own = relative(resolve(fileURLToPath(new URL('..', import.meta.url))), path)
    if (rel && rel.length <= 512 && !/[\x00-\x1f:]/.test(rel) && !isAbsolute(rel) && !rel.split('/').some(part => ['..', 'node_modules', '.venv'].includes(part))
      && (!own || own.startsWith('..') || isAbsolute(own))) result = rel
  } catch { /* unavailable */ }
  if (locationPaths.size >= 512) locationPaths.delete(locationPaths.keys().next().value!)
  locationPaths.set(key, result)
  return result
}

function captureCallsite(): Callsite | null {
  if (process.env.NETGREENER_CAPTURE_CALLSITES !== '1') return null
  const revision = process.env.NETGREENER_GIT_SHA ?? ''
  if (!process.env.NETGREENER_PROJECT_DIR || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) return null
  try {
    const root = process.env.NETGREENER_PROJECT_DIR
    const previous = Error.prepareStackTrace
    const previousLimit = Error.stackTraceLimit
    let frames: NodeJS.CallSite[]
    try {
      Error.prepareStackTrace = (_error, stack) => stack
      Error.stackTraceLimit = 32
      frames = new Error().stack as unknown as NodeJS.CallSite[]
    } finally { Error.prepareStackTrace = previous; Error.stackTraceLimit = previousLimit }
    for (const frame of frames.slice(0, 32)) {
      const filename = frame.getFileName()
      const line = frame.getLineNumber(), column = frame.getColumnNumber()
      if (!filename || !line || !column || filename.startsWith('node:')) continue
      const rel = applicationPath(root, revision, filename)
      if (!rel) continue
      const generated = filename.startsWith('file:') ? fileURLToPath(filename) : filename
      const map = findSourceMap(generated)
      if (map) {
        const entry = map.findEntry(line - 1, column - 1) as { originalSource?: string; originalLine?: number }
        const payload = map.payload as { sources?: string[]; sourcesContent?: Array<string | null> }
        const source = entry.originalSource
        if (!source || entry.originalLine == null || !Number.isInteger(entry.originalLine) || entry.originalLine < 0) return null
        const original = source.startsWith('file:') ? fileURLToPath(source) : isAbsolute(source) ? source : resolve(dirname(generated), source)
        const originalRel = applicationPath(root, revision, original)
        const index = payload.sources?.indexOf(source) ?? -1
        const content = payload.sourcesContent?.[index]
        if (!originalRel || typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024
          || statSync(original).size > 2 * 1024 * 1024 || readFileSync(original, 'utf8') !== content) return null
        return { path: originalRel, line: entry.originalLine + 1, function: (frame.getFunctionName() ?? '').slice(0, 128), source_revision: revision, method: 'runtime_source_map' }
      }
      return { path: rel, line, function: (frame.getFunctionName() ?? '').slice(0, 128), source_revision: revision, method: 'runtime_stack' }
    }
  } catch { /* unavailable, never fail application */ }
  return null
}

export function executionLinksSnapshot(): Record<string, unknown> {
  return { schema_version: 1, links: executionLinks.map(row => ({ ...row, execution_context: { ...row.execution_context }, ...(row.callsite ? { callsite: { ...row.callsite } } : {}) })), dropped: executionLinksDropped }
}

export function acknowledgeExecutionLinks(snapshot: Record<string, unknown>): void {
  const rows = snapshot.links as typeof executionLinks
  if (rows && rows.every((row, index) => JSON.stringify(row) === JSON.stringify(executionLinks[index]))) {
    executionLinks.splice(0, rows.length)
    executionLinksDropped = Math.max(0, executionLinksDropped - Number(snapshot.dropped ?? 0))
  }
}

type FindingScopeTarget = { finding_id: number; source_revision: string; scope_id: string; workload_id: string; baseline_run_id?: number | null }
type ApiExpectation = 'retry_on_failure' | 'single_call' | 'repetition_allowed' | 'unknown'
type ApiAttempt = { execution_id: string; step_id: string; tenant_id: string | null; scope_step_id: string;
  operation_group_id: string; attempt: number; expectation: ApiExpectation; previous_attempt_step_id: string | null }
const findingMeters = new Map<number, FindingScopeMeter>()
export class FindingScopeMeter {
  private apiAttempts: ApiAttempt[] = []
  private activeScopes = new Set<string>()
  private samples: number[] = []
  private invocations: Array<{ execution_id: string; step_id: string; tenant_id: string | null }> = []
  private complete = true
  private errors = 0
  constructor(readonly target: FindingScopeTarget) {
    if (!Number.isSafeInteger(target.finding_id) || target.finding_id <= 0 || findingMeters.has(target.finding_id) || findingMeters.size >= 200
      || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(target.source_revision) || !target.scope_id || target.scope_id.length > 200
      || !target.workload_id || target.workload_id.length > 128) throw new Error('Invalid or duplicate finding scope')
    findingMeters.set(target.finding_id, this)
  }
  measure<T>(fn: () => T): T {
    if (!meteringAllowed()) return fn()
    return runWithExecution({}, () => {
      const context = currentExecutionContext()!
      const invocation = { execution_id: context.execution_id, step_id: context.step_id, tenant_id: getTenantContext()?.tenantId || null }
      this.activeScopes.add(context.step_id)
      const start = performance.now()
      const finish = () => {
        this.activeScopes.delete(context.step_id)
        if (this.samples.length < 200) {
          this.samples.push(performance.now() - start)
          this.invocations.push(invocation)
        } else this.complete = false
      }
      try {
        const value = fn()
        if (value && typeof (value as unknown as PromiseLike<unknown>).then === 'function') {
          return Promise.resolve(value).then(result => { finish(); return result }, error => { this.errors++; finish(); throw error }) as T
        }
        finish(); return value
      } catch (error) { this.errors++; finish(); throw error }
    })
  }
  /** One declared logical request; no arguments or request fingerprints retained. */
  operation(expectation: ApiExpectation = 'unknown'): { attempt: <T>(fn: () => T) => T } {
    if (!['retry_on_failure', 'single_call', 'repetition_allowed', 'unknown'].includes(expectation)) throw new Error('Invalid API operation expectation')
    const owner = currentExecutionContext(), tenant = getTenantContext()?.tenantId || null
    const scoped = owner && this.activeScopes.has(owner.step_id)
    const group = randomUUID().replace(/-/g, '')
    let index = 0, previous: string | null = null, busy = false
    return { attempt: <T>(fn: () => T): T => {
      if (!meteringAllowed()) return fn()
      if (!scoped || !this.activeScopes.has(owner.step_id) || busy || index >= 200 || currentExecutionContext()?.execution_id !== owner.execution_id
        || (getTenantContext()?.tenantId || null) !== tenant) { this.complete = false; return fn() }
      busy = true
      const attempt = ++index, previousStep = previous
      return runWithExecution({}, () => {
        const context = currentExecutionContext()!
        const finish = () => {
          busy = false; previous = context.step_id
          if (this.apiAttempts.length < 200) this.apiAttempts.push({ execution_id: context.execution_id, step_id: context.step_id,
            tenant_id: tenant, scope_step_id: owner.step_id, operation_group_id: group, attempt, expectation,
            previous_attempt_step_id: previousStep })
          else this.complete = false
        }
        try {
          const value = fn()
          if (value && typeof (value as unknown as PromiseLike<unknown>).then === 'function') {
            return Promise.resolve(value).then(result => { finish(); return result }, error => { finish(); throw error }) as T
          }
          finish(); return value
        } catch (error) { finish(); throw error }
      })
    } }
  }
  snapshot(): Record<string, unknown> {
    const scopes = new Set(this.invocations.map(row => row.step_id))
    const attempts = this.apiAttempts.filter(row => scopes.has(row.scope_step_id)).map(row => ({ ...row }))
    return { ...this.target, samples_ms: [...this.samples], scope_invocations: this.invocations.map(value => ({ ...value })),
      ...(attempts.length ? { api_attempts: attempts } : {}), complete: this.complete, errors: this.errors }
  }
  acknowledge(samples: number[], errors: number, attempts: ApiAttempt[] = []): void {
    if (samples.every((value, i) => this.samples[i] === value)) {
      this.samples = this.samples.slice(samples.length)
      this.invocations = this.invocations.slice(samples.length)
      this.errors = Math.max(0, this.errors - errors)
      this.apiAttempts = this.apiAttempts.filter(row => !attempts.some(value => JSON.stringify(value) === JSON.stringify(row)))
    }
  }
}
export function findingMeasurementsSnapshot(): Record<string, unknown> {
  return { schema_version: 1, measurements: [...findingMeters.values()].map(meter => meter.snapshot()).filter(row => (row.samples_ms as number[]).length > 0) }
}
export function acknowledgeFindingMeasurements(snapshot: Record<string, unknown>): void {
  for (const row of (snapshot.measurements ?? []) as Array<Record<string, unknown>>) {
    findingMeters.get(row.finding_id as number)?.acknowledge(row.samples_ms as number[], row.errors as number, row.api_attempts as ApiAttempt[] | undefined)
  }
}
const executionIdPattern = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/
const validId = (value: unknown): value is string => typeof value === 'string'
  && (value.length === 32 || value.length === 36) && executionIdPattern.test(value)

export function validateExecutionContext(value: unknown): ExecutionContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const obj = value as Record<string, unknown>
  if (Object.keys(obj).sort().join(',') !== 'execution_id,link_state,parent_step_id,schema_version,step_id') return null
  if (obj.schema_version !== 1 || !validId(obj.execution_id) || !validId(obj.step_id)) return null
  if (obj.parent_step_id !== null && (!validId(obj.parent_step_id) || obj.parent_step_id === obj.step_id)) return null
  if (typeof obj.link_state !== 'string' || !['root', 'local', 'propagated', 'missing', 'invalid'].includes(obj.link_state)) return null
  if (['local', 'propagated'].includes(String(obj.link_state)) !== (obj.parent_step_id !== null)) return null
  return Object.freeze({ ...obj }) as ExecutionContext
}

export function currentExecutionContext(): ExecutionContext | null {
  return executionStorage.getStore() ?? null
}

export function executionCarrier(): ExecutionCarrier | null {
  const ctx = currentExecutionContext()
  return ctx ? { schema_version: 1, execution_id: ctx.execution_id, step_id: ctx.step_id } : null
}

export function executionHeaders(): Record<string, string> {
  const carrier = executionCarrier()
  return carrier ? { [EXECUTION_HEADER]: JSON.stringify(carrier) } : {}
}

export function newExecutionContext(opts: {
  carrier?: unknown; boundary?: boolean; executionId?: string; stepId?: string
} = {}): ExecutionContext {
  let executionId = opts.executionId
  let parent: string | null = null
  let state: ExecutionContext['link_state'] = opts.boundary ? 'missing' : 'root'
  let carrier = opts.carrier
  if (typeof carrier === 'string') {
    try { carrier = carrier.length <= 512 ? JSON.parse(carrier) : null } catch { carrier = null }
  }
  if (opts.carrier !== undefined && opts.carrier !== null) {
    const obj = carrier as Record<string, unknown> | null
    if (obj && typeof obj === 'object' && !Array.isArray(obj)
      && Object.keys(obj).sort().join(',') === 'execution_id,schema_version,step_id'
      && obj.schema_version === 1 && validId(obj.execution_id) && validId(obj.step_id)) {
      executionId = obj.execution_id; parent = obj.step_id; state = 'propagated'
    } else { executionId = undefined; state = 'invalid' }
  } else if (!opts.boundary && !executionId) {
    const active = currentExecutionContext()
    if (active) { executionId = active.execution_id; parent = active.step_id; state = 'local' }
  }
  const ctx = validateExecutionContext({ schema_version: 1, execution_id: executionId ?? randomUUID().replace(/-/g, ''),
    step_id: opts.stepId ?? randomUUID().replace(/-/g, ''), parent_step_id: parent, link_state: state })
  if (!ctx) throw new Error('Invalid execution identity or self-parent link')
  if (meteringAllowed()) {
    const callsite = captureCallsite()
    if (callsite) {
      if (executionLinks.length < 200) executionLinks.push({ execution_context: ctx, tenant_id: getTenantContext()?.tenantId || null, callsite })
      else executionLinksDropped++
    }
  }
  return ctx
}

export function runWithExecution<T>(opts: {
  carrier?: unknown; boundary?: boolean; executionId?: string; context?: ExecutionContext
}, fn: () => T): T {
  const ctx = opts.context ? validateExecutionContext(opts.context) : newExecutionContext(opts)
  if (!ctx) throw new Error('Invalid execution context')
  if (meteringAllowed()) {
    const row = { execution_context: ctx, tenant_id: getTenantContext()?.tenantId || null }
    if (!executionLinks.some(existing => JSON.stringify(existing) === JSON.stringify(row))) {
      if (executionLinks.length < 200) executionLinks.push(row)
      else executionLinksDropped++
    }
  }
  return executionStorage.run(ctx, fn)
}

/**
 * Current inbound HTTP / task unit for outbound attribution.
 *
 * Prefer ``resolveServiceUnit`` when route metadata may appear after middleware
 * entry (Express). Callers that await work (outbound fetch) must snapshot
 * ``attributionServiceUnit()`` when the call begins. Static ``serviceUnit``
 * remains for workers/batch.
 */
export type RequestAttribution = {
  serviceUnit?: string
  resolveServiceUnit?: () => string
}

const storage = new AsyncLocalStorage<RequestAttribution | null>()

export function runWithRequestAttribution<T>(
  attribution: RequestAttribution | null,
  fn: () => T,
): T {
  return storage.run(attribution, fn)
}

/**
 * Bind attribution for frameworks (e.g. Fastify) whose hooks return before the
 * route runs — ``run()`` would exit too early. Cleared implicitly by the next
 * ``run``/``enterWith`` on another request.
 */
export function enterRequestAttribution(attribution: RequestAttribution | null): void {
  storage.enterWith(attribution)
}

export function getRequestAttribution(): RequestAttribution | null {
  return storage.getStore() ?? null
}

export function attributionServiceUnit(): string | null {
  const store = getRequestAttribution()
  if (!store) return null
  if (typeof store.resolveServiceUnit === 'function') {
    try {
      const resolved = store.resolveServiceUnit()
      if (typeof resolved === 'string' && resolved.trim()) return resolved.trim()
    } catch {
      // Fall through to static unit.
    }
  }
  const staticUnit = (store.serviceUnit || '').trim()
  return staticUnit || null
}
