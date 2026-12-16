import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearPostalShipmentSearch,
  isPostalServiceRoute,
  loadPostalShipmentSearch,
  savePostalShipmentSearch,
} from './shipmentSearch'

describe('postal shipment search persistence', () => {
  const values = new Map<string, string>()

  beforeEach(() => {
    values.clear()
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    })
  })

  it('restores the search after navigating away and remounting the page', () => {
    savePostalShipmentSearch('workspace-1', 'user-1', 'Baghdad 100')

    expect(loadPostalShipmentSearch('workspace-1', 'user-1')).toBe('Baghdad 100')
  })

  it('keeps searches scoped to the workspace and user', () => {
    savePostalShipmentSearch('workspace-1', 'user-1', 'Baghdad')

    expect(loadPostalShipmentSearch('workspace-2', 'user-1')).toBe('')
    expect(loadPostalShipmentSearch('workspace-1', 'user-2')).toBe('')
  })

  it('retains the search on Post Service routes and clears it when leaving the module', () => {
    savePostalShipmentSearch('workspace-1', 'user-1', 'Baghdad')

    expect(isPostalServiceRoute('/post-service')).toBe(true)
    expect(isPostalServiceRoute('/post-service/shipments/123')).toBe(true)
    expect(isPostalServiceRoute('/post-service/account-statement')).toBe(true)
    expect(isPostalServiceRoute('/sales')).toBe(false)

    clearPostalShipmentSearch('workspace-1', 'user-1')
    expect(loadPostalShipmentSearch('workspace-1', 'user-1')).toBe('')
  })

  it('continues working when session storage is unavailable', () => {
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: () => { throw new Error('storage unavailable') },
        setItem: () => { throw new Error('storage unavailable') },
      },
    })

    expect(() => savePostalShipmentSearch('workspace-1', 'user-1', 'Baghdad')).not.toThrow()
    expect(loadPostalShipmentSearch('workspace-1', 'user-1')).toBe('')
  })
})
