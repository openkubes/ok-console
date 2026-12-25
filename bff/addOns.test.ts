// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { AddOnConfigurationError, INSTALLED_ADD_ONS, resolveEnabledAddOns } from './addOns.mjs'

describe('add-on enablement (Add-on Lifecycle, Increment A)', () => {
  it('enables every installed add-on when unset, none when empty, a subset in catalog order', () => {
    expect(resolveEnabledAddOns({})).toEqual(INSTALLED_ADD_ONS)
    expect(resolveEnabledAddOns({ OK_CONSOLE_ADDONS: '' })).toEqual([])
    expect(resolveEnabledAddOns({ OK_CONSOLE_ADDONS: ' observability , resource-explorer ' })).toEqual(['resource-explorer', 'observability'])
    expect(resolveEnabledAddOns({ OK_CONSOLE_ADDONS: 'observability' })).toEqual(['observability'])
  })

  it('refuses startup for an unknown or repeated id', () => {
    expect(() => resolveEnabledAddOns({ OK_CONSOLE_ADDONS: 'resource-explorer,helm-releases' })).toThrow(AddOnConfigurationError)
    expect(() => resolveEnabledAddOns({ OK_CONSOLE_ADDONS: 'observability,observability' })).toThrow(/more than once/)
    try { resolveEnabledAddOns({ OK_CONSOLE_ADDONS: '../x' }) } catch (error) { expect((error as AddOnConfigurationError).problems[0]).toMatch(/not an add-on of this Console release/) }
  })
})
