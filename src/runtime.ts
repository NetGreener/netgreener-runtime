import { meteringAllowed, runtimeWindowIntervalMs, startRuntimeControls } from './runtimeControls.js'
import { hostname } from 'node:os'
import { findingMeasurementsSnapshot, acknowledgeFindingMeasurements, executionLinksSnapshot, acknowledgeExecutionLinks } from './requestContext.js'
import { flushAgentConsumption } from './agentConsumption.js'
import { NetGreenerClient } from './sdk/client.js'
import { CLI_VERSION } from './cli/helpText.js'

import { ServiceRuntimeAggregator } from './aggregator.js'
import { carbonFactorDict } from './carbonLedger.js'
import {
  configReady,
  loadRuntimeConfig,
  type RuntimeConfig,
} from './config.js'
import type { RuntimeSessionMetadata } from './types.js'
import { type RunSessionCreatePayload, type UploadResult } from './uploader.js'
import {
  resolveObservationExporter,
  type ObservationExporter,
} from './exporter.js'
import { newRuntimeWindowId } from './windowId.js'
import {
  attachWindowTenantToRunContext,
  getTenantContext,
  tenantConfigFromRuntime,
} from './tenantContext.js'
import { enrichRunContextForAnomaly } from './runContextEnrichment.js'
import { getOccupancyTracker } from './occupancyTracker.js'
import {
  getExternalAggregator,
  getOriginalFetch,
  installOutboundInstrumentation,
} from './externalApiMeter.js'
import {
  buildMcpLatencyV0,
  getMcpToolLedger,
  type McpToolLedger,
} from './mcpToolMeter.js'
import {
  CPU_SOURCE_PROCESS,
  MEMORY_SOURCE_PROCESS,
  beginProcessResourceSample,
  endProcessResourceSample,
} from './processResources.js'
import {
  buildRuntimeHealthV0,
  markHooksActive,
  mergeHealthIntoMetadata,
  noteExportAttempt,
  noteExportMode,
  noteExportResult,
  noteFlushSkippedInFlight,
  _resetRuntimeHealthForTests,
} from './runtimeHealth.js'
import {
  resolveLifecycle,
  type ResolvedRuntimeLifecycle,
  type RuntimeModePreference,
} from './lifecycle.js'

function vercelDeploymentHosts(): string[] {
  const hosts: string[] = []
  for (const key of ['VERCEL_URL', 'VERCEL_BRANCH_URL', 'VERCEL_PROJECT_PRODUCTION_URL']) {
    const raw = String(process.env[key] || '').trim()
    if (!raw) continue
    try {
      const host = (raw.includes('://') ? new URL(raw).hostname : raw.split('/')[0] || '')
        .toLowerCase()
        .replace(/^\*\./, '')
        .replace(/^www\./, '')
      if (host) hosts.push(host)
    } catch {
      /* ignore a malformed deployment host */
    }
  }
  return hosts
}

export type FlushKind = 'periodic' | 'shutdown' | 'manual' | 'invoke_end'

export type NetGreenerRuntimeOptions = {
  config?: RuntimeConfig
  collector?: string
  framework?: string
  fetchImpl?: typeof fetch
  /** MP2: defaults to direct upload exporter (unchanged pipeline). */
  exporter?: ObservationExporter
  onFlush?: (result: UploadResult, payload: RunSessionCreatePayload) => void
  /**
   * Lifecycle preference (auto | persistent | ephemeral).
   * Default auto — serverless signals → ephemeral flush policy.
   */
  runtimeMode?: RuntimeModePreference
}

/**
 * Process-wide runtime controller: record samples, periodic flush, shutdown flush.
 * Ephemeral timers run only during active invocations; idle flush sends the tail.
 */
export class NetGreenerRuntime {
  readonly config: RuntimeConfig
  readonly lifecycleInfo: ResolvedRuntimeLifecycle
  private readonly aggregator = new ServiceRuntimeAggregator()
  private readonly collector: string
  private readonly framework: string
  private readonly fetchImpl: typeof fetch
  private readonly exporter: ObservationExporter
  private readonly onFlush?: NetGreenerRuntimeOptions['onFlush']
  private timer: NodeJS.Timeout | null = null
  private stopControls?: () => void
  private readonly windowCheckpoints = new Set<() => void>()
  private flushing = false
  private started = false
  private outboundInstalled = false
  /** In-flight HTTP/task units — gates ephemeral idle flush. */
  private inFlight = 0
  private invokeFlushScheduled = false
  /** Exact pending window; observations arriving during retries stay separate. */
  private pendingPayload: RunSessionCreatePayload | null = null
  private cpuWindowMark = beginProcessResourceSample()

  constructor(opts: NetGreenerRuntimeOptions = {}) {
    this.config = opts.config ?? loadRuntimeConfig()
    this.collector = opts.collector ?? 'express_middleware'
    this.framework = opts.framework ?? 'express'
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.lifecycleInfo = resolveLifecycle({ mode: opts.runtimeMode })
    this.exporter =
      opts.exporter ??
      resolveObservationExporter(undefined, {
        lifecycle: this.lifecycleInfo.lifecycle,
      })
    this.onFlush = opts.onFlush
  }

  get lifecycle(): ResolvedRuntimeLifecycle['lifecycle'] {
    return this.lifecycleInfo.lifecycle
  }

  get enabled(): boolean {
    return configReady(this.config).ok && meteringAllowed(this.config)
  }

  private ensureOutboundMeter(): void {
    if (this.outboundInstalled || !this.enabled) return
    this.outboundInstalled = true
    const firstPartyHosts = [
      ...String(process.env.NETGREENER_FIRST_PARTY_HOSTS || '')
        .split(',')
        .map((h) => h.trim().toLowerCase().replace(/^\*\./, '').replace(/^www\./, ''))
        .filter(Boolean),
      ...vercelDeploymentHosts(),
    ]
    try {
      const apiHost = new URL(this.config.apiUrl).hostname
      const excluded = [...(apiHost ? [apiHost] : []), ...firstPartyHosts]
      installOutboundInstrumentation({
        excludedHosts: excluded,
      })
    } catch {
      installOutboundInstrumentation({
        excludedHosts: firstPartyHosts,
      })
    }
  }

  /** Prefer unwrapped fetch so telemetry uploads are never metered. */
  private uploadFetch(): typeof fetch {
    return getOriginalFetch() ?? this.fetchImpl
  }

  private scheduleWindow(milliseconds: number): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    // Serverless timers exist only while an invocation is active. Never wait
    // for this timer to deliver a short invocation's final partial window.
    if (this.lifecycle === 'ephemeral' && this.inFlight === 0) return
    this.timer = setInterval(() => { void this.flush('periodic') }, milliseconds)
    this.timer.unref?.()
  }

  start(): void {
    if (this.started) return
    this.started = true
    if (!configReady(this.config).ok) return
    let pauseCpu: NodeJS.CpuUsage | null = null
    let pauseAt = 0
    if (!meteringAllowed(this.config)) {
      pauseAt = Date.now()
      pauseCpu = process.cpuUsage()
    }
    this.stopControls = startRuntimeControls(this.config, this.uploadFetch(), (enabled) => {
      if (!enabled) {
        pauseAt = Date.now()
        pauseCpu = process.cpuUsage()
      } else if (pauseCpu) {
        const delta = process.cpuUsage(pauseCpu)
        this.cpuWindowMark.cpuStart.user += delta.user
        this.cpuWindowMark.cpuStart.system += delta.system
        this.aggregator.excludePausedTime(Date.now() - pauseAt)
        pauseCpu = null
      }
    }, milliseconds => this.scheduleWindow(milliseconds))
    markHooksActive({
      processKind: this.framework,
      exportMode: this.exporter.mode,
    })
    noteExportMode(this.exporter.mode)
    this.ensureOutboundMeter()
    // Persistent path unchanged: periodic flush. Ephemeral must not depend on it.
    this.scheduleWindow(runtimeWindowIntervalMs(this.config))
  }

  /** Mark start of an inbound request/task (ephemeral idle-flush accounting). */
  beginRequest(checkpoint?: () => void): () => void {
    if (checkpoint) this.windowCheckpoints.add(checkpoint)
    if (this.lifecycle === 'ephemeral' && this.inFlight === 0 && !this.pendingPayload &&
        !this.aggregator.hasData() && !getExternalAggregator().hasData() && !getMcpToolLedger().hasCalls()) {
      // A reused serverless instance may have been suspended for hours. Start
      // the new invocation's resource window here rather than including idle time.
      this.aggregator.resetWindow()
      this.cpuWindowMark = beginProcessResourceSample()
      getOccupancyTracker().takeWindowSnapshot()
    }
    this.inFlight += 1
    if (this.lifecycle === 'ephemeral' && this.inFlight === 1) this.scheduleWindow(runtimeWindowIntervalMs(this.config))
    return () => { if (checkpoint) this.windowCheckpoints.delete(checkpoint) }
  }

  /**
   * Mark end of an inbound request/task. In ephemeral mode, schedules a flush
   * when no requests remain in flight (safe under concurrency).
   *
   * ``deferInvokeFlush`` only skips that idle flush. The Next.js adapter uses
   * it so the upload runs from ``after()`` / ``waitUntil`` after the response
   * closes. Express, Fastify, and Lambda callers keep the default.
   */
  endRequest(opts?: { deferInvokeFlush?: boolean }): void {
    if (this.inFlight > 0) this.inFlight -= 1
    if (this.lifecycle !== 'ephemeral') return
    if (this.inFlight === 0 && this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (opts?.deferInvokeFlush) return
    if (this.invokeFlushScheduled) return
    this.invokeFlushScheduled = true
    void Promise.resolve().then(() => {
      this.invokeFlushScheduled = false
      if (this.inFlight === 0) {
        void this.flush('invoke_end')
      }
    })
  }

  /** Explicit serverless invoke-end flush (Lambda finally / platform adapter). */
  async flushForInvokeEnd(): Promise<UploadResult | null> {
    return this.flush('invoke_end')
  }

  /** Test helper: in-flight request counter. */
  _inFlightForTests(): number {
    return this.inFlight
  }

  stop(): void {
    this.stopControls?.()
    this.stopControls = undefined
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.started = false
  }

  recordHttp(sample: {
    method: string
    path: string
    statusCode: number
    durationMs: number
    /** Measured process CPU ms (from begin/endProcessResourceSample). */
    cpuTimeMs?: number
    /** Measured RSS KiB at request end. */
    peakRssKb?: number
    unitType?: string
  }): void {
    if (!this.enabled) return
    this.ensureOutboundMeter()
    markHooksActive({
      processKind: this.framework,
      exportMode: this.exporter.mode,
    })
    const serviceUnit = `${sample.method.toUpperCase()} ${sample.path}`
    this.aggregator.record({
      serviceUnit,
      unitType: sample.unitType || 'http_route',
      durationMs: sample.durationMs,
      error: sample.statusCode >= 400,
      tenantId: getTenantContext()?.tenantId ?? null,
      ...(sample.cpuTimeMs !== undefined ? { cpuTimeMs: sample.cpuTimeMs } : {}),
      ...(sample.peakRssKb !== undefined ? { peakRssKb: sample.peakRssKb } : {}),
    })
  }

  /** Record a background job / worker task sample (BullMQ, cron, scripts). */
  recordTask(sample: {
    serviceUnit: string
    durationMs: number
    error?: boolean
    tenantId?: string | null
    cpuTimeMs?: number
    peakRssKb?: number
    completed?: boolean
    completionDurationMs?: number
  }): void {
    if (!this.enabled) return
    this.ensureOutboundMeter()
    markHooksActive({
      processKind: this.framework,
      exportMode: this.exporter.mode,
    })
    this.aggregator.record({
      serviceUnit: sample.serviceUnit,
      unitType: 'task',
      completed: sample.completed,
      completionDurationMs: sample.completionDurationMs,
      durationMs: sample.durationMs,
      error: Boolean(sample.error),
      tenantId: sample.tenantId ?? getTenantContext()?.tenantId ?? null,
      ...(sample.cpuTimeMs !== undefined ? { cpuTimeMs: sample.cpuTimeMs } : {}),
      ...(sample.peakRssKb !== undefined ? { peakRssKb: sample.peakRssKb } : {}),
    })
  }

  private async exportPendingWindow(): Promise<UploadResult> {
    const payload = this.pendingPayload!
    noteExportAttempt(this.exporter.mode)
    let result: UploadResult
    try {
      result = await this.exporter.exportRunSessionWindow(
        this.config,
        structuredClone(payload),
        this.uploadFetch(),
      )
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    noteExportResult(
      result.ok,
      result.ok ? undefined : 'error' in result ? result.error : 'export_failed',
    )
    if (result.ok) this.pendingPayload = null
    // Observers must not mutate a pending retry or turn an ACK into a retry.
    try {
      this.onFlush?.(result, structuredClone(payload))
    } catch {
      /* Export state is independent of application observer failures. */
    }
    return result
  }

  async flush(kind: FlushKind = 'manual'): Promise<UploadResult | null> {
    if (!this.enabled) return null
    if (process.env.NETGREENER_AGENT_JOURNAL && !this.config.dryRun && meteringAllowed(this.config)) {
      try {
        const client = new NetGreenerClient({ baseUrl: `${this.config.apiUrl}/api/v1`, token: this.config.token,
          orgId: this.config.organizationId ?? undefined, fetchImpl: this.uploadFetch() })
        await flushAgentConsumption((_path, body) => client.postAgentConsumption(this.config.projectId, body), this.config.projectId, this.config.apiUrl)
      } catch { process.emitWarning('NetGreener agent accounting remains pending; upload failed') }
    }
    if (this.flushing) {
      noteFlushSkippedInFlight()
      return null
    }
    if (this.pendingPayload) {
      this.flushing = true
      try {
        return await this.exportPendingWindow()
      } finally {
        this.flushing = false
      }
    }
    const externalAgg = getExternalAggregator()
    const mcpLedger = getMcpToolLedger()
    for (const checkpoint of this.windowCheckpoints) {
      try { checkpoint() } catch { /* Telemetry must not interrupt customer work. */ }
    }
    if (((this.started && this.lifecycle === 'persistent' && kind !== 'manual') || this.inFlight > 0) && !this.aggregator.hasData()) {
      this.aggregator.record({ serviceUnit: 'Process resources', unitType: 'process', completed: false,
        durationMs: Math.max(0.001, Date.now() - this.aggregator.windowStartedMs()),
        peakRssKb: endProcessResourceSample(this.cpuWindowMark).rssKb })
    }
    const hasRuntime = this.aggregator.hasData()
    const hasExternal = externalAgg.hasData()
    if (!hasRuntime && !hasExternal && !mcpLedger.hasCalls()) return null

    this.flushing = true
    let mcpSnapshot: McpToolLedger | null = null
    noteExportMode(this.exporter.mode)
    const windowStartedMs = this.aggregator.windowStartedMs()
    const snapshot = hasRuntime ? this.aggregator.takeSnapshot() : null
    if (!hasRuntime) this.aggregator.resetWindow()
    const externalSnapshot = hasExternal ? externalAgg.takeSnapshot() : null
    const previousCpuMark = this.cpuWindowMark
    try {
      const windowSeconds = Math.max(0.001, (Date.now() - windowStartedMs) / 1000)
      const windowCpuSeconds = endProcessResourceSample(this.cpuWindowMark).cpuTimeMs / 1000
      this.cpuWindowMark = beginProcessResourceSample()
      // Trend energy estimate from one process CPU delta, not overlapping requests.
      const busySeconds = snapshot ? windowCpuSeconds : 0
      const util = Math.min(1, busySeconds / Math.max(windowSeconds, 0.001))
      const windowEnergyKwh =
        (this.config.estimateTdpWatts * util * windowSeconds) / 1000 / 3600

      const occupancy = getOccupancyTracker().takeWindowSnapshot()
      // Crude window RAM (GiB·h) from peak RSS — allocated by occupancy when present.
      const peakRssKb = snapshot ? snapshot.maxPeakRssKb() : 0
      const windowRamGbHours =
        peakRssKb > 0
          ? (peakRssKb / 1024 / 1024) * (windowSeconds / 3600)
          : null
      const runtimeV0 = snapshot
        ? snapshot.buildV0({
            collector: this.collector,
            framework: this.framework,
            windowEnergyKwh,
            windowSeconds,
            windowRamGbHours,
            windowCpuSeconds,
            occupancy,
          })
        : null
      if (snapshot && !runtimeV0) {
        this.aggregator.mergeSnapshot(snapshot)
        if (externalSnapshot) externalAgg.mergeSnapshot(externalSnapshot)
        return null
      }

      const externalV0 = externalSnapshot ? externalSnapshot.buildV0() : null
      mcpSnapshot = mcpLedger.hasCalls() ? mcpLedger.takeSnapshot() : null
      const mcpV0 = mcpSnapshot ? mcpSnapshot.buildV0() : null
      if (mcpSnapshot && !mcpV0) {
        mcpLedger.mergeSnapshot(mcpSnapshot)
        mcpSnapshot = null
      }
      const latencyV0 = buildMcpLatencyV0(
        mcpV0,
        (externalV0 as Record<string, unknown> | null) ?? null,
        windowSeconds,
      )

      const end = new Date()
      const start = new Date(end.getTime() - windowSeconds * 1000)
      const windowId = newRuntimeWindowId()
      // Prefer effective RuntimeConfig over ambient process.env.
      const tenantConfig = tenantConfigFromRuntime(this.config)
      const runContext: Record<string, unknown> = {
        client: 'netgreener_node_runtime',
        runtime_flush_kind: kind,
        reporting_interval_seconds: runtimeWindowIntervalMs(this.config) / 1000,
        reporting_window_kind: kind === 'periodic' ? 'interval' : 'partial',
        measured_scope: 'process',
        resource_scope: 'process',
        runtime_lifecycle: this.lifecycleInfo.lifecycle,
        runtime_platform: this.lifecycleInfo.platform,
        runtime_capabilities: this.lifecycleInfo.capabilities,
        ...(this.config.deployEnvironment
          ? { deploy_environment: this.config.deployEnvironment }
          : {}),
        ...(this.config.releaseTag ? { release_tag: this.config.releaseTag } : {}),
      }
      enrichRunContextForAnomaly(runContext)
      attachWindowTenantToRunContext(runContext, {
        runtimeV0: runtimeV0 ?? undefined,
        externalV0: externalV0 ?? undefined,
        tenantConfig,
        activeContext: getTenantContext(),
      })

      const measuredRss = snapshot?.hasMeasuredRss() ?? false
      const carbonFactor = carbonFactorDict()
      const session_metadata: RuntimeSessionMetadata = {
        finding_measurements_v1: findingMeasurementsSnapshot(),
        execution_links_v1: executionLinksSnapshot(),
        run_context: runContext,
        ...(runtimeV0 ? { service_runtime_v0: runtimeV0 } : {}),
        ...(externalV0 ? { external_api_v0: externalV0 } : {}),
        ...(mcpV0 ? { mcp_tool_v0: mcpV0 } : {}),
        ...(latencyV0 ? { mcp_latency_v0: latencyV0 } : {}),
        measurement_provenance: {
          capture_v1: {
            schema_version: 1,
            collector_name: this.collector,
            collector_version: CLI_VERSION,
            measurement_method: runtimeV0 ? 'mixed' : 'unavailable',
            calculation_version: 'tdp_utilization_v1',
          },
          cpu_source: runtimeV0 ? CPU_SOURCE_PROCESS : 'unavailable',
          memory_source: measuredRss ? MEMORY_SOURCE_PROCESS : 'unavailable',
          energy_model: runtimeV0 ? 'tdp_utilization_estimate' : 'unavailable',
          gpu_scope: 'none',
          gpu_source: 'unavailable',
          carbon_factor: carbonFactor,
          evidence_grades: {
            schema_version: 1,
            policy_version: 'r9_v0',
            metrics: {
              local_energy: {
                metric: 'local_energy',
                grade: runtimeV0 ? 'G1' : 'G0',
                reasons: runtimeV0 ? ['estimated_power_tdp'] : ['no_runtime_units'],
              },
              local_carbon: {
                metric: 'local_carbon',
                grade: runtimeV0 ? 'G1' : 'G0',
                reasons: runtimeV0
                  ? ['estimated_power_tdp', carbonFactor.source]
                  : ['no_runtime_units'],
              },
            },
            combined_floor_grade: runtimeV0 ? 'G1' : 'G0',
            notes: ['vendor_carbon_separate_ledger'],
          },
        },
      }
      mergeHealthIntoMetadata(session_metadata, buildRuntimeHealthV0())

      const payload: RunSessionCreatePayload = {
        project_id: this.config.projectId,
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        server_name: hostname() || null,
        energy_kwh: windowEnergyKwh,
        runtime_window_id: windowId,
        session_metadata,
      }

      this.pendingPayload = structuredClone(payload)
      acknowledgeFindingMeasurements(session_metadata.finding_measurements_v1 as Record<string, unknown>)
      acknowledgeExecutionLinks(session_metadata.execution_links_v1 as Record<string, unknown>)
      return await this.exportPendingWindow()
    } catch (err) {
      this.cpuWindowMark = previousCpuMark
      noteExportResult(false, err instanceof Error ? err.message : String(err))
      if (snapshot) this.aggregator.mergeSnapshot(snapshot)
      if (externalSnapshot) externalAgg.mergeSnapshot(externalSnapshot)
      if (mcpSnapshot) getMcpToolLedger().mergeSnapshot(mcpSnapshot)
      const result: UploadResult = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
      try {
        this.onFlush?.(result, {
          project_id: this.config.projectId,
          start_time: new Date().toISOString(),
          end_time: new Date().toISOString(),
          runtime_window_id: newRuntimeWindowId(),
          session_metadata: {},
        })
      } catch {
        /* Observer errors must never escape telemetry flush. */
      }
      return result
    } finally {
      this.flushing = false
    }
  }

  async shutdown(): Promise<UploadResult | null> {
    this.stop()
    const hadPending = this.pendingPayload !== null
    const result = await this.flush('shutdown')
    if (hadPending && result?.ok) {
      return (await this.flush('shutdown')) ?? result
    }
    return result
  }
}

let globalRuntime: NetGreenerRuntime | null = null

export function getRuntime(opts?: NetGreenerRuntimeOptions): NetGreenerRuntime {
  if (!globalRuntime) {
    globalRuntime = new NetGreenerRuntime(opts)
  }
  return globalRuntime
}

/** Test helper — reset singleton. */
export function _resetRuntimeForTests(): void {
  globalRuntime?.stop()
  globalRuntime = null
  _resetRuntimeHealthForTests()
}
