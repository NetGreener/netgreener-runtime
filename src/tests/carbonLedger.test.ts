import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ServiceRuntimeAggregator } from '../aggregator.js'
import { afterEach, describe, it } from 'node:test'

import {
  DEFAULT_FACTOR_SOURCE,
  DEFAULT_GRID_KG_CO2E_PER_KWH,
  defaultGridFactor,
  energyKwhToCarbonG,
  energyKwhToCarbonKg,
} from '../carbonLedger.js'

describe('carbonLedger (Python twin)', () => {
  const prev = process.env.NETGREENER_CARBON_KG_PER_KWH

  afterEach(() => {
    if (prev === undefined) delete process.env.NETGREENER_CARBON_KG_PER_KWH
    else process.env.NETGREENER_CARBON_KG_PER_KWH = prev
  })

  it('defaults to 0.276 kg/kWh with netgreener_default_grid provenance', () => {
    delete process.env.NETGREENER_CARBON_KG_PER_KWH
    const fac = defaultGridFactor()
    assert.equal(fac.value, DEFAULT_GRID_KG_CO2E_PER_KWH)
    assert.equal(fac.source, DEFAULT_FACTOR_SOURCE)
    assert.equal(fac.unit, 'kg_co2e_per_kwh')
  })

  it('honors NETGREENER_CARBON_KG_PER_KWH override', () => {
    process.env.NETGREENER_CARBON_KG_PER_KWH = '0.5'
    const fac = defaultGridFactor()
    assert.equal(fac.value, 0.5)
    assert.equal(fac.source, 'env:NETGREENER_CARBON_KG_PER_KWH')
  })

  it('converts kWh to carbon g using the ledger factor', () => {
    delete process.env.NETGREENER_CARBON_KG_PER_KWH
    const { carbonKg } = energyKwhToCarbonKg(1)
    assert.equal(carbonKg, 0.276)
    const { carbonG } = energyKwhToCarbonG(1)
    assert.equal(carbonG, 276)
  })
})


it('preserves shared missingness and zero contract for JS/TS callers', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../netgreener_contracts/fixtures/carbon_missingness_v1.json', import.meta.url), 'utf8'))
  const factor = { ...defaultGridFactor(), value: .276 }
  for (const row of fixture.cases) {
    const { carbonKg } = energyKwhToCarbonKg(row.energy, factor)
    assert.equal(carbonKg, row.carbon, row.name)
    assert.equal(energyKwhToCarbonG(row.energy, factor).carbonG, carbonKg === null ? null : carbonKg * 1000, row.name)
  }
  for (const value of [NaN, Infinity, -Infinity, undefined]) {
    assert.equal(energyKwhToCarbonKg(value, factor).carbonKg, null)
  }
  for (const value of [-1, NaN, Infinity]) {
    assert.equal(energyKwhToCarbonKg(1, { ...factor, value }).carbonKg, null)
  }
  assert.equal(energyKwhToCarbonKg(1, { ...factor, value: 0 }).carbonKg, 0)
  assert.equal(energyKwhToCarbonKg(1e308, { ...factor, value: 10 }).carbonKg, null)
  assert.equal(energyKwhToCarbonG(1e308, { ...factor, value: 1 }).carbonG, null)
})


it('preserves missing allocation budgets without losing observed calls', () => {
  for (const energy of [null, undefined, -1, NaN, Infinity, 0, 2, 1e308]) {
    const aggregator = new ServiceRuntimeAggregator()
    aggregator.record({ serviceUnit: 'GET /health', durationMs: 10, tenantId: 'synthetic-tenant' })
    const packet = aggregator.buildV0({ collector: 'fixture', framework: 'fixture', windowEnergyKwh: energy, windowSeconds: 1 })
    assert.ok(packet)
    const known = typeof energy === 'number' && Number.isFinite(energy) && energy >= 0
    assert.ok(packet.by_tenant)
    for (const row of [...packet.units, ...packet.by_tenant['synthetic-tenant'].units]) {
      assert.equal(row.calls, 1)
      assert.equal(row.energy_kwh, known ? energy : null)
      assert.equal(row.carbon_g, known ? energyKwhToCarbonG(energy).carbonG : null)
    }
    assert.equal(packet.allocation_reconciliation_v0?.passed, known ? true : null)
    if (!known) assert.equal(packet.allocation_reconciliation_v0?.availability, energy == null ? 'missing' : 'invalid')
  }
})
