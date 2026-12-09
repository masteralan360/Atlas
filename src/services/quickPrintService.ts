import { getAppSetting, setAppSetting } from '@/local-db/settings'
import { isWindowsTauri } from '@/lib/platform'
import { printService, type SystemPrinterInfo } from '@/services/printService'

const QUICK_PRINT_SETTINGS_PREFIX = 'quick_print_settings:'

export interface QuickPrintSettings {
    enabled: boolean
    printer: SystemPrinterInfo | null
}

export interface QuickPrintTemplate {
    id: string
    workspace_id?: string
    active?: boolean
    primary?: boolean
}

export interface QuickPrintDocument {
    blob: Blob
    title: string
    format: 'a4' | 'receipt'
}

export interface QuickPrintFlow<TTemplate extends QuickPrintTemplate> {
    workspaceId: string
    flowKey: string
    documentId: string
    loadTemplates: () => Promise<TTemplate[]>
    isCompatible: (template: TTemplate) => boolean
    renderDocument: (template: TTemplate, selection?: unknown) => Promise<QuickPrintDocument>
    persistDocument?: (
        template: TTemplate,
        document: QuickPrintDocument,
        selection?: unknown,
    ) => Promise<void | { storagePending?: boolean }>
}

export type QuickPrintStartResult<TTemplate> =
    | { status: 'selection-required'; templates: TTemplate[] }
    | { status: 'printed'; template: TTemplate; storagePending?: boolean }
    | { status: 'already-running' }

export class QuickPrintError extends Error {
    constructor(readonly reason: 'unsupported-platform' | 'disabled' | 'printer-unconfigured' | 'printer-unavailable' | 'no-primary-template' | 'template-unavailable') {
        super(reason)
        this.name = 'QuickPrintError'
    }
}

const inFlightPrints = new Set<string>()

function assertSupportedPlatform() {
    if (!isWindowsTauri()) throw new QuickPrintError('unsupported-platform')
}

function settingsKey(workspaceId: string) {
    return `${QUICK_PRINT_SETTINGS_PREFIX}${workspaceId}`
}

function normalizeSettings(value: string | undefined): QuickPrintSettings {
    if (!value) return { enabled: false, printer: null }

    try {
        const parsed = JSON.parse(value) as Partial<QuickPrintSettings>
        const printer = parsed.printer
        return {
            enabled: parsed.enabled === true,
            printer: printer && typeof printer.name === 'string' && printer.name.trim()
                ? {
                    name: printer.name,
                    identifier: typeof printer.identifier === 'string' ? printer.identifier : printer.name,
                    interface_type: typeof printer.interface_type === 'string' ? printer.interface_type : 'System printer',
                    ...(typeof printer.displayName === 'string' ? { displayName: printer.displayName } : {})
                }
                : null
        }
    } catch {
        return { enabled: false, printer: null }
    }
}

function printLockKey<TTemplate extends QuickPrintTemplate>(flow: Pick<QuickPrintFlow<TTemplate>, 'workspaceId' | 'flowKey' | 'documentId'>) {
    return `${flow.workspaceId}:${flow.flowKey}:${flow.documentId}`
}

async function assertQuickPrintAvailable(workspaceId: string) {
    assertSupportedPlatform()
    const settings = await quickPrintService.getSettings(workspaceId)
    if (!settings.enabled) throw new QuickPrintError('disabled')
    if (!settings.printer) throw new QuickPrintError('printer-unconfigured')

    try {
        const printers = await printService.listAllSystemPrinters()
        const availablePrinter = printers.find((printer) =>
            printer.identifier === settings.printer?.identifier || printer.name === settings.printer?.name
        )
        if (!availablePrinter) throw new QuickPrintError('printer-unavailable')

        if (await printService.isQuickPrintPrinterAvailable(availablePrinter.name)) {
            return { printer: availablePrinter }
        }
    } catch (error) {
        if (error instanceof QuickPrintError) throw error
        throw new QuickPrintError('printer-unavailable')
    }

    throw new QuickPrintError('printer-unavailable')
}

async function loadEligibleTemplates<TTemplate extends QuickPrintTemplate>(flow: QuickPrintFlow<TTemplate>) {
    const rows = await flow.loadTemplates()
    return rows.filter((template) =>
        template.workspace_id === flow.workspaceId
        && template.active === true
        && template.primary === true
        && flow.isCompatible(template)
    )
}

async function printTemplate<TTemplate extends QuickPrintTemplate>(
    flow: QuickPrintFlow<TTemplate>,
    template: TTemplate,
    selection?: unknown,
) {
    const { printer } = await assertQuickPrintAvailable(flow.workspaceId)
    const eligible = await loadEligibleTemplates(flow)
    const selectedTemplate = eligible.find((candidate) => candidate.id === template.id)
    if (!selectedTemplate) throw new QuickPrintError('template-unavailable')

    const document = await flow.renderDocument(selectedTemplate, selection)
    const persistence = flow.persistDocument
        ? await flow.persistDocument(selectedTemplate, document, selection)
        : undefined
    await printService.printPdfDirectToSystemPrinter(document.blob, printer.name, document.title)
    return { template: selectedTemplate, storagePending: persistence?.storagePending }
}

export const quickPrintService = {
    async getSettings(workspaceId: string): Promise<QuickPrintSettings> {
        if (!workspaceId) return { enabled: false, printer: null }
        return normalizeSettings(await getAppSetting(settingsKey(workspaceId)))
    },

    async setEnabled(workspaceId: string, enabled: boolean): Promise<QuickPrintSettings> {
        assertSupportedPlatform()
        const settings = await this.getSettings(workspaceId)
        const next = { ...settings, enabled }
        await setAppSetting(settingsKey(workspaceId), JSON.stringify(next))
        return next
    },

    async setPrinter(workspaceId: string, printer: SystemPrinterInfo): Promise<QuickPrintSettings> {
        assertSupportedPlatform()
        const settings = await this.getSettings(workspaceId)
        const next = { ...settings, printer }
        await setAppSetting(settingsKey(workspaceId), JSON.stringify(next))
        return next
    },

    async listPrinters(): Promise<SystemPrinterInfo[]> {
        assertSupportedPlatform()
        return printService.listAllSystemPrinters()
    },

    async start<TTemplate extends QuickPrintTemplate>(
        flow: QuickPrintFlow<TTemplate>,
    ): Promise<QuickPrintStartResult<TTemplate>> {
        assertSupportedPlatform()
        const lockKey = printLockKey(flow)
        if (inFlightPrints.has(lockKey)) return { status: 'already-running' }
        inFlightPrints.add(lockKey)
        try {
            await assertQuickPrintAvailable(flow.workspaceId)
            const templates = await loadEligibleTemplates(flow)
            if (templates.length === 0) throw new QuickPrintError('no-primary-template')
            if (templates.length > 1) return { status: 'selection-required', templates }

            const result = await printTemplate(flow, templates[0])
            return { status: 'printed', ...result }
        } finally {
            inFlightPrints.delete(lockKey)
        }
    },

    async printSelected<TTemplate extends QuickPrintTemplate>(
        flow: QuickPrintFlow<TTemplate>,
        templateId: string,
        selection?: unknown,
    ): Promise<QuickPrintStartResult<TTemplate>> {
        assertSupportedPlatform()
        const lockKey = printLockKey(flow)
        if (inFlightPrints.has(lockKey)) return { status: 'already-running' }
        inFlightPrints.add(lockKey)
        try {
            const eligible = await loadEligibleTemplates(flow)
            const template = eligible.find((candidate) => candidate.id === templateId)
            if (!template) throw new QuickPrintError('template-unavailable')
            const result = await printTemplate(flow, template, selection)
            return { status: 'printed', ...result }
        } finally {
            inFlightPrints.delete(lockKey)
        }
    }
}
