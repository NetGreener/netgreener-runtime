/** Opt-in monitoring journal; no inference, enforcement or shared-learning export. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { currentExecutionContext, runWithExecution, executionCarrier, type ExecutionContext } from './requestContext.js'
import { getTenantContext } from './tenantContext.js'
import { meteringAllowed } from './runtimeControls.js'

export const AGENT_CARRIER_KEY = 'netgreener/agent_v1'
type Owner = { agent_id: string; agent_version: string; execution_id: string; parent_execution_id: string | null; tenant_id: string | null }
export type AgentObservation = {
  schema_version: 1; event_id: string; revision: number; kind: 'api' | 'mcp' | 'lifecycle'; observed_at: string
  agent_id: string | null; agent_version: string | null; execution_id: string | null; parent_execution_id: string | null
  tenant_id: string | null; provider?: string; model?: string | null; input_tokens?: number | null; output_tokens?: number | null
  inventory_id?: string
  duration_ms?: number; error?: boolean; status?: 'running' | 'completed' | 'failed' | 'cancelled'
}
const owners = new Map<string, Owner>()
let journalFaults = 0
export function configureAgentMonitoring(path: string): void {
  owners.clear()
  process.env.NETGREENER_AGENT_JOURNAL = resolve(path)
  mkdirSync(dirname(resolve(path)), { recursive: true })
}
function append(event: AgentObservation): void {
  const path = process.env.NETGREENER_AGENT_JOURNAL
  if (!path || !meteringAllowed()) return
  try {
    if (existsSync(path) && statSync(path).size > 64 * 1024 * 1024) throw new Error('Journal full')
    mkdirSync(dirname(resolve(path)), { recursive: true })
    appendFileSync(path, JSON.stringify(event) + '\n', { mode: 0o600 })
    const fd = openSync(path, 'r+'); try { fsyncSync(fd) } finally { closeSync(fd) }
  } catch {
    journalFaults += 1
    process.emitWarning('NetGreener agent journal unavailable; accounting coverage incomplete')
  }
}
function owner(id?: string): Owner | null {
  try { return lookupOwner(id) } catch {
    journalFaults += 1
    process.emitWarning('NetGreener agent ownership unavailable; coverage incomplete')
    return null
  }
}
function lookupOwner(id?: string): Owner | null {
  if (!id) return null
  const cached = owners.get(id)
  if (cached) return cached
  const path = process.env.NETGREENER_AGENT_JOURNAL
  if (!path || !existsSync(path)) return null
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue
    const event = JSON.parse(line) as AgentObservation
    if (event.execution_id === id && event.agent_id) {
      const result = { agent_id: event.agent_id, agent_version: event.agent_version ?? 'unversioned', execution_id: id,
        parent_execution_id: event.parent_execution_id, tenant_id: event.tenant_id }
      if (owners.size < 4096) owners.set(id, result)
      return result
    }
  }
  return null
}
function event(kind: AgentObservation['kind'], id: string, own: Owner | null): AgentObservation {
  return { schema_version: 1, event_id: id, revision: 1, kind, observed_at: new Date().toISOString(),
    agent_id: null, agent_version: null, execution_id: null, parent_execution_id: null, tenant_id: null, ...own }
}
export function agentCarrier(): Record<string, unknown> | null {
  const own = owner(currentExecutionContext()?.execution_id)
  return own ? { schema_version: 1, ...own, execution: executionCarrier() } : null
}
export function adoptAgentCarrier(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const carrier = value as Record<string, unknown>
  const id = currentExecutionContext()?.execution_id
  if (carrier.schema_version !== 1 || carrier.execution_id !== id || carrier.tenant_id !== (getTenantContext()?.tenantId ?? null)
    || typeof carrier.agent_id !== 'string' || !carrier.agent_id || carrier.agent_id.length > 128) return
  const own: Owner = { agent_id: carrier.agent_id, agent_version: String(carrier.agent_version ?? 'unversioned').slice(0, 128),
    execution_id: id!, parent_execution_id: typeof carrier.parent_execution_id === 'string' ? carrier.parent_execution_id : null,
    tenant_id: getTenantContext()?.tenantId ?? null }
  if (owners.size < 4096) owners.set(id!, own)
  append({ ...event('lifecycle', id + ':adopt:' + currentExecutionContext()!.step_id, own), status: 'running' })
}
export function runAgentExecution<T>(options: { agentId: string; agentVersion?: string }, fn: () => T): T {
  if (!options.agentId || options.agentId.length > 128 || (options.agentVersion?.length ?? 0) > 128) throw new Error('Invalid agent identity')
  if (!process.env.NETGREENER_AGENT_JOURNAL) configureAgentMonitoring(resolve('.netgreener', 'agent-consumption-' + process.pid + '.jsonl'))
  const parent = owner(currentExecutionContext()?.execution_id)
  return runWithExecution({ executionId: randomUUID().replace(/-/g, '') }, () => {
    const id = currentExecutionContext()!.execution_id
    const own: Owner = { agent_id: options.agentId, agent_version: options.agentVersion ?? 'unversioned', execution_id: id,
      parent_execution_id: parent?.execution_id ?? null, tenant_id: getTenantContext()?.tenantId ?? null }
    if (owners.size < 4096) owners.set(id, own)
    // Use the deploying process's binding only on the originating start, never from a carrier.
    const inventory = process.env.NETGREENER_AGENT_INVENTORY_ID
    const binding = inventory?.length === 64 && /^[0-9a-f]+$/.test(inventory) ? { inventory_id: inventory } : {}
    append({ ...event('lifecycle', id + ':start', own), status: 'running', ...binding })
    const finish = (status: 'completed' | 'failed') => append({ ...event('lifecycle', id + ':end', own), status })
    try {
      const result = fn()
      if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
        return Promise.resolve(result).then(value => { finish('completed'); return value }, error => { finish('failed'); throw error }) as T
      }
      finish('completed'); return result
    } catch (error) { finish('failed'); throw error }
  })
}
export function recordAgentOperation(opts: { operationId: string; context?: ExecutionContext | null; provider: string;
  model?: string | null; inputTokens?: number | null; outputTokens?: number | null; durationMs?: number; error?: boolean;
  kind?: 'api' | 'mcp'; tenantId?: string | null; revision?: number }): void {
  if (!process.env.NETGREENER_AGENT_JOURNAL) return
  let own = owner(opts.context?.execution_id)
  if (own && own.tenant_id !== (opts.tenantId ?? null)) own = null
  append({ ...event(opts.kind ?? 'api', opts.operationId, own), tenant_id: opts.tenantId ?? null,
    revision: opts.revision ?? 1, provider: opts.provider, model: opts.model ?? null,
    input_tokens: opts.inputTokens ?? null, output_tokens: opts.outputTokens ?? null,
    duration_ms: opts.durationMs ?? 0, error: opts.error ?? false })
}
export function pendingAgentConsumption(): { schema_version: 1; events: AgentObservation[]; journal_faults: number; through: number } {
  const path = process.env.NETGREENER_AGENT_JOURNAL
  if (!path || !existsSync(path)) return { schema_version: 1, events: [], journal_faults: journalFaults, through: 0 }
  // Only terminated records count. Separate appends with a leading newline so a
  // torn acknowledgement cannot concatenate into a larger, false checkpoint.
  const checkpoints = existsSync(path + '.ack') ? readFileSync(path + '.ack', 'utf8').split('\n').slice(0, -1)
    .filter(line => /^\d+$/.test(line)).map(Number).filter(Number.isSafeInteger) : []
  const ack = Math.max(0, ...checkpoints)
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n')
  const events = lines.slice(ack, ack + 1000).filter(Boolean).map(line => JSON.parse(line) as AgentObservation)
  return { schema_version: 1, events, journal_faults: journalFaults, through: ack + events.length }
}
export async function flushAgentConsumption(send: (path: string, body: unknown) => Promise<unknown>, projectId: number, destination = 'explicit-transport'): Promise<unknown> {
  const path = process.env.NETGREENER_AGENT_JOURNAL
  if (!path) return { accepted: 0 }
  const binding = JSON.stringify([destination, projectId])
  if (existsSync(path + '.binding') && readFileSync(path + '.binding', 'utf8') !== binding) throw new Error('Journal bound to another API/project')
  if (!existsSync(path + '.binding')) appendFileSync(path + '.binding', binding, { mode: 0o600 })
  const batch = pendingAgentConsumption()
  if (!batch.events.length) return { accepted: 0 }
  const result = await send(`/runsessions/project/${projectId}/agent-consumption`, {
    schema_version: 1, events: batch.events, journal_faults: batch.journal_faults })
  appendFileSync(path + '.ack', '\n' + String(batch.through) + '\n', { mode: 0o600 })
  const fd = openSync(path + '.ack', 'r+'); try { fsyncSync(fd) } finally { closeSync(fd) }
  return result
}
