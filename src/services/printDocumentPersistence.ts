import { db, type Invoice, type InvoiceVersion } from '@/local-db'
import { saveInvoiceFromSnapshot } from '@/local-db/hooks'
import { persistInvoiceVersion } from '@/services/invoiceVersionService'
import { reportPdfProgress } from '@/services/pdfProgress'
import type { InvoicePrintFormat } from '@/services/pdfGenerator'

export type InvoiceSnapshotInput = Omit<
    Invoice,
    'id' | 'workspaceId' | 'createdAt' | 'updatedAt' | 'syncStatus' | 'lastSyncedAt' | 'version' | 'isDeleted' | 'invoiceid'
> & { invoiceid?: string }

export interface PersistPrintDocumentOptions {
    workspaceId: string
    invoiceData: InvoiceSnapshotInput
    effectiveId: string
    blob: Blob
    format: InvoicePrintFormat
    author: { id?: string; name?: string }
    metadata?: Record<string, unknown>
    resolveFinalBlob?: (savedInvoice: Invoice) => Promise<Blob>
}

export interface PersistedPrintDocument {
    invoice: Invoice
    version: InvoiceVersion
}

/** Saves an invoice snapshot, then its immutable PDF version through the existing R2 retry path. */
export async function persistPrintDocument({
    workspaceId,
    invoiceData,
    effectiveId,
    blob,
    format,
    author,
    metadata,
    resolveFinalBlob,
}: PersistPrintDocumentOptions): Promise<PersistedPrintDocument> {
    const snapshotData: InvoiceSnapshotInput = {
        ...invoiceData,
        sourceId: effectiveId,
        createdBy: invoiceData.createdBy || author.id,
        createdByName: invoiceData.createdByName || author.name,
        printFormat: format,
        ...(format === 'a4' ? { pdfBlobA4: blob } : { pdfBlobReceipt: blob }),
    }

    let savedInvoice = await saveInvoiceFromSnapshot(workspaceId, snapshotData, effectiveId)
    const confirmedInvoice = await db.invoices.get(effectiveId)
    if (confirmedInvoice) savedInvoice = confirmedInvoice
    if (!savedInvoice) throw new Error('Invoice snapshot could not be saved')

    const finalBlob = resolveFinalBlob ? await resolveFinalBlob(savedInvoice) : blob
    reportPdfProgress(0.96, 'print.progressSavingInvoice')
    const version = await persistInvoiceVersion({
        invoice: { ...savedInvoice, sourceId: savedInvoice.sourceId || effectiveId },
        blob: finalBlob,
        format,
        author: { id: author.id, name: author.name || savedInvoice.createdByName },
        metadata,
    })
    reportPdfProgress(1, 'print.progressSavingInvoice')

    return { invoice: savedInvoice, version }
}
