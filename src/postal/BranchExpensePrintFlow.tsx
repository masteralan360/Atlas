import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { fetchCachedCustomTemplates } from '@/lib/cachedCustomTemplates'
import {
  POSTAL_BRANCH_EXPENSE_STATEMENT_TEMPLATE_KEY,
  buildCustomTemplateLayoutPdf, createCustomTemplatePreview, getCustomTemplateTarget, getStoredCustomTemplateLabel,
  getCustomTemplatePrintLanguageWarning, isCustomTemplatePrintLanguageCompatible, readCustomTemplateLayout,
  resolveCustomTemplatePrintLanguage, type StoredCustomTemplateRow,
} from '@/lib/customTemplates'
import type { CustomTemplateLayout } from '@/lib/printPreviewEditorStore'
import { fetchPostalBranchExpensePrint, type PostalBranchExpensePrintData, type PostalBranchExpensePrintInput } from '@/local-db/postalInternalExpenses'
import { printPdfBlob } from '@/services/pdfPrintService'
import { PrintFlow } from '@/ui/components/PrintFlow'
import { useWorkspace } from '@/workspace'
import type { PostalLocationCatalog } from './domain'
import { postalStatementPrintSize } from './PostalStatementPrintLayout'

const templateKey = POSTAL_BRANCH_EXPENSE_STATEMENT_TEMPLATE_KEY

export function BranchExpensePrintFlow({ input, catalog, onClose }: {
  input: PostalBranchExpensePrintInput
  catalog: PostalLocationCatalog
  onClose: () => void
}) {
  const { t, i18n } = useTranslation()
  const { features, workspaceName } = useWorkspace()
  const printLang = resolveCustomTemplatePrintLanguage(features.print_lang, i18n.language)
  const title = t('postal.internalExpense.printTitle')
  const target = getCustomTemplateTarget(templateKey)
  const [templates, setTemplates] = useState<StoredCustomTemplateRow[]>([])
  const [selection, setSelection] = useState<{
    data: PostalBranchExpensePrintData
    template?: StoredCustomTemplateRow
    layout: CustomTemplateLayout
  } | null>(null)
  const controller = useRef<AbortController>()

  useEffect(() => {
    let cancelled = false
    void fetchCachedCustomTemplates(input.workspaceId, { moduleTypeKey: templateKey, activeOnly: true })
      .then((rows) => {
        if (!cancelled) setTemplates(rows.filter((row) => Boolean(readCustomTemplateLayout(row))))
      })
      .catch((error) => { console.error('[BranchExpensePrintFlow] Could not load print templates:', error) })
    return () => {
      cancelled = true
      controller.current?.abort()
    }
  }, [input.workspaceId])

  if (!target) return null
  const options = {
    workspaceId: input.workspaceId,
    workspaceName,
    features,
    printLang,
    postalLocationCatalog: catalog,
    postalBranchExpenseStatementData: selection?.data,
    postalAccountStatementLayout: selection?.layout,
  }
  const preview = selection ? createCustomTemplatePreview(target, options) : undefined

  return (
    <PrintFlow
      isOpen
      onClose={onClose}
      title={title}
      originId={input.branchId}
      customTemplate={{
        moduleTypeKey: templateKey,
        nativeTemplateKey: target.nativeTemplateKey,
        templateId: selection?.template?.id,
        label: selection?.template ? getStoredCustomTemplateLabel(selection.template) : title,
      }}
      templatePreview={preview}
      initialTemplateLayout={selection?.layout}
      generateTemplateLayoutBlob={(layout, printLangOverride, effectiveId) => buildCustomTemplateLayoutPdf({
        target, layout, values: {}, options: { ...options, printLang: printLangOverride || printLang },
        effectiveId, fieldMode: 'layoutOverrides',
      })}
      features={features}
      workspaceName={workspaceName}
      module="global"
      allowTemplateFieldEditing
      showSaveButton={false}
      showStandardPdfActions
      allowA4Document
      printSelectionOptions={[{
        format: 'a4', nativeTemplateKey: target.nativeTemplateKey, label: title,
        description: t('postal.internalExpense.printTemplateDescription'),
      }]}
      printSelectionTemplates={templates.map((template) => ({
        format: 'a4',
        template,
        label: getStoredCustomTemplateLabel(template),
        description: t('postal.internalExpense.savedTemplateDescription'),
        primary: template.primary,
        disabled: !isCustomTemplatePrintLanguageCompatible(template, printLang),
        warning: getCustomTemplatePrintLanguageWarning(template, printLang, t),
      }))}
      onPrintSelection={async (_format, template, nativeTemplateKey) => {
        if ((template?.module_type_key ?? nativeTemplateKey) !== templateKey
          || (template && !isCustomTemplatePrintLanguageCompatible(template, printLang))) return false
        const layout: CustomTemplateLayout = (template && readCustomTemplateLayout(template)) || {
          version: 1, label: title, moduleTypeKey: templateKey, nativeTemplateKey: target.nativeTemplateKey,
          page: postalStatementPrintSize, fields: {}, fieldOrders: {}, fieldLabelOverrides: {},
          annotations: [], texts: [], images: [], shapes: [], updatedAt: new Date().toISOString(),
        }
        const request = new AbortController()
        controller.current = request
        try {
          const data = await fetchPostalBranchExpensePrint(input, request.signal)
          if (request.signal.aborted) return false
          setSelection({ data, template, layout })
        } catch (error) {
          if (request.signal.aborted) return false
          throw error
        }
      }}
      onPreviewPrint={(blob) => printPdfBlob(blob, { title })}
    />
  )
}
