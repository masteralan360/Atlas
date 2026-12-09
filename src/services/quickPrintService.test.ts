import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings = new Map<string, string>()
const mocks = vi.hoisted(() => ({
    isWindowsTauri: vi.fn(),
    listAllSystemPrinters: vi.fn(),
    isQuickPrintPrinterAvailable: vi.fn(),
    printPdfDirectToSystemPrinter: vi.fn(),
    getAppSetting: vi.fn(),
    setAppSetting: vi.fn(),
}))

vi.mock('@/lib/platform', () => ({
    isWindowsTauri: mocks.isWindowsTauri,
}))

vi.mock('@/local-db/settings', () => ({
    getAppSetting: mocks.getAppSetting,
    setAppSetting: mocks.setAppSetting,
}))

vi.mock('@/services/printService', () => ({
    printService: {
        listAllSystemPrinters: mocks.listAllSystemPrinters,
        isQuickPrintPrinterAvailable: mocks.isQuickPrintPrinterAvailable,
        printPdfDirectToSystemPrinter: mocks.printPdfDirectToSystemPrinter,
    },
}))

import { quickPrintService, type QuickPrintFlow, type QuickPrintTemplate } from './quickPrintService'

interface Template extends QuickPrintTemplate {
    label: string
}

const workspaceId = 'workspace-1'
const savedPrinter = {
    name: 'Office Printer',
    identifier: 'Office Printer',
    interface_type: 'System printer',
}

function createFlow(templates: Template[], calls: string[] = []): QuickPrintFlow<Template> {
    return {
        workspaceId,
        flowKey: 'orders',
        documentId: 'order-1',
        loadTemplates: vi.fn().mockResolvedValue(templates),
        isCompatible: (template) => template.label !== 'incompatible',
        renderDocument: vi.fn(async (template) => {
            calls.push(`render:${template.id}`)
            return { blob: new Blob(['pdf']), title: template.label, format: 'a4' as const }
        }),
        persistDocument: vi.fn(async (template) => {
            calls.push(`save:${template.id}`)
            return { storagePending: true }
        }),
    }
}

function storeSettings(value: { enabled: boolean; printer: typeof savedPrinter | null }) {
    settings.set(`quick_print_settings:${workspaceId}`, JSON.stringify(value))
}

describe('quickPrintService', () => {
    beforeEach(() => {
        settings.clear()
        vi.clearAllMocks()
        mocks.isWindowsTauri.mockReturnValue(true)
        mocks.getAppSetting.mockImplementation(async (key: string) => settings.get(key))
        mocks.setAppSetting.mockImplementation(async (key: string, value: string) => {
            settings.set(key, value)
        })
        mocks.listAllSystemPrinters.mockResolvedValue([savedPrinter])
        mocks.isQuickPrintPrinterAvailable.mockResolvedValue(true)
        mocks.printPdfDirectToSystemPrinter.mockImplementation(async () => undefined)
        storeSettings({ enabled: true, printer: savedPrinter })
    })

    it('persists Quick Print preferences independently on the device', async () => {
        await quickPrintService.setEnabled(workspaceId, false)

        expect(mocks.setAppSetting).toHaveBeenCalledWith(
            `quick_print_settings:${workspaceId}`,
            JSON.stringify({ enabled: false, printer: savedPrinter }),
        )
        expect(await quickPrintService.getSettings(workspaceId)).toEqual({ enabled: false, printer: savedPrinter })
    })

    it('rejects configuration and printing outside Windows Tauri', async () => {
        mocks.isWindowsTauri.mockReturnValue(false)
        const flow = createFlow([
            { id: 'primary', workspace_id: workspaceId, active: true, primary: true, label: 'Primary' },
        ])

        await expect(quickPrintService.setEnabled(workspaceId, true)).rejects.toMatchObject({
            reason: 'unsupported-platform',
        })
        await expect(quickPrintService.listPrinters()).rejects.toMatchObject({
            reason: 'unsupported-platform',
        })
        await expect(quickPrintService.start(flow)).rejects.toMatchObject({
            reason: 'unsupported-platform',
        })
        expect(mocks.setAppSetting).not.toHaveBeenCalled()
        expect(mocks.printPdfDirectToSystemPrinter).not.toHaveBeenCalled()
    })

    it('prints a single eligible primary template after document persistence', async () => {
        const calls: string[] = []
        const flow = createFlow([
            { id: 'primary', workspace_id: workspaceId, active: true, primary: true, label: 'Primary' },
            { id: 'inactive', workspace_id: workspaceId, active: false, primary: true, label: 'Inactive' },
            { id: 'secondary', workspace_id: workspaceId, active: true, primary: false, label: 'Secondary' },
            { id: 'other-workspace', workspace_id: 'workspace-2', active: true, primary: true, label: 'Other' },
            { id: 'incompatible', workspace_id: workspaceId, active: true, primary: true, label: 'incompatible' },
        ], calls)

        const result = await quickPrintService.start(flow)

        expect(result).toMatchObject({ status: 'printed', template: { id: 'primary' }, storagePending: true })
        expect(calls).toEqual(['render:primary', 'save:primary'])
        expect(mocks.printPdfDirectToSystemPrinter).toHaveBeenCalledTimes(1)
        expect(mocks.printPdfDirectToSystemPrinter).toHaveBeenCalledWith(expect.any(Blob), savedPrinter.name, 'Primary')
    })

    it('returns only eligible primary templates for multiple-template selection', async () => {
        const flow = createFlow([
            { id: 'one', workspace_id: workspaceId, active: true, primary: true, label: 'One' },
            { id: 'two', workspace_id: workspaceId, active: true, primary: true, label: 'Two' },
            { id: 'inactive', workspace_id: workspaceId, active: false, primary: true, label: 'Inactive' },
            { id: 'secondary', workspace_id: workspaceId, active: true, primary: false, label: 'Secondary' },
        ])

        const result = await quickPrintService.start(flow)

        expect(result.status).toBe('selection-required')
        if (result.status === 'selection-required') {
            expect(result.templates.map((template) => template.id)).toEqual(['one', 'two'])
        }
        expect(mocks.printPdfDirectToSystemPrinter).not.toHaveBeenCalled()
    })

    it('prints the selected template directly after revalidating the filtered list', async () => {
        const flow = createFlow([
            { id: 'one', workspace_id: workspaceId, active: true, primary: true, label: 'One' },
            { id: 'two', workspace_id: workspaceId, active: true, primary: true, label: 'Two' },
            { id: 'disabled', workspace_id: workspaceId, active: false, primary: true, label: 'Disabled' },
        ])
        const selection = await quickPrintService.start(flow)
        expect(selection.status).toBe('selection-required')

        const result = await quickPrintService.printSelected(flow, 'two', { printVersion: 'original' })

        expect(result).toMatchObject({ status: 'printed', template: { id: 'two' } })
        expect(flow.renderDocument).toHaveBeenCalledWith(expect.objectContaining({ id: 'two' }), { printVersion: 'original' })
        expect(mocks.printPdfDirectToSystemPrinter).toHaveBeenCalledTimes(1)
    })

    it('blocks concurrent executions for the same order', async () => {
        let releaseRender!: () => void
        const renderGate = new Promise<void>((resolve) => { releaseRender = resolve })
        const flow = createFlow([
            { id: 'primary', workspace_id: workspaceId, active: true, primary: true, label: 'Primary' },
        ])
        flow.renderDocument = vi.fn(async (template) => {
            await renderGate
            return { blob: new Blob(['pdf']), title: template.label, format: 'a4' as const }
        })

        const firstExecution = quickPrintService.start(flow)
        await vi.waitFor(() => expect(flow.renderDocument).toHaveBeenCalledTimes(1))
        const repeatedExecution = await quickPrintService.start(flow)
        expect(repeatedExecution).toEqual({ status: 'already-running' })

        releaseRender()
        await expect(firstExecution).resolves.toMatchObject({ status: 'printed', template: { id: 'primary' } })
        expect(mocks.printPdfDirectToSystemPrinter).toHaveBeenCalledTimes(1)
    })

    it('does not fall back when there is no activated primary template', async () => {
        const flow = createFlow([
            { id: 'secondary', workspace_id: workspaceId, active: true, primary: false, label: 'Secondary' },
        ])

        await expect(quickPrintService.start(flow)).rejects.toMatchObject({ reason: 'no-primary-template' })
        expect(mocks.printPdfDirectToSystemPrinter).not.toHaveBeenCalled()
    })

    it('does not print while disabled or without a saved printer', async () => {
        const flow = createFlow([
            { id: 'primary', workspace_id: workspaceId, active: true, primary: true, label: 'Primary' },
        ])

        storeSettings({ enabled: false, printer: savedPrinter })
        await expect(quickPrintService.start(flow)).rejects.toMatchObject({ reason: 'disabled' })

        storeSettings({ enabled: true, printer: null })
        await expect(quickPrintService.start(flow)).rejects.toMatchObject({ reason: 'printer-unconfigured' })
        expect(mocks.printPdfDirectToSystemPrinter).not.toHaveBeenCalled()
    })

    it('reports an unavailable saved printer and leaves the saved choice intact', async () => {
        mocks.listAllSystemPrinters.mockResolvedValue([])
        const flow = createFlow([
            { id: 'primary', workspace_id: workspaceId, active: true, primary: true, label: 'Primary' },
        ])

        await expect(quickPrintService.start(flow)).rejects.toMatchObject({ reason: 'printer-unavailable' })
        expect(await quickPrintService.getSettings(workspaceId)).toEqual({ enabled: true, printer: savedPrinter })
        expect(mocks.printPdfDirectToSystemPrinter).not.toHaveBeenCalled()
    })

    it('does not print again when storage retry is represented by the pending version queue', async () => {
        const flow = createFlow([
            { id: 'primary', workspace_id: workspaceId, active: true, primary: true, label: 'Primary' },
        ])

        await quickPrintService.start(flow)

        expect(mocks.printPdfDirectToSystemPrinter).toHaveBeenCalledTimes(1)
        expect(flow.persistDocument).toHaveBeenCalledTimes(1)
    })
})
