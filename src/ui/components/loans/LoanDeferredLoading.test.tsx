import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Loan } from '@/local-db/models'
import type { WorkspaceFeatures } from '@/workspace'

const { useLoanDetails, useLoans, usePartnerAccountStatement } = vi.hoisted(() => ({
    useLoanDetails: vi.fn(),
    useLoans: vi.fn(() => []),
    usePartnerAccountStatement: vi.fn(() => ({})),
}))

vi.mock('@/auth', () => ({ useAuth: () => ({ user: { id: 'user-1', workspaceId: 'workspace-1' } }) }))
vi.mock('@/local-db', () => ({ useLoans }))
vi.mock('@/local-db/database', () => ({ db: {} }))
vi.mock('@/local-db/hooks', () => ({ useLoanDetails }))
vi.mock('@/hooks/usePartnerAccountStatement', () => ({ usePartnerAccountStatement }))
vi.mock('@/lib/customTemplates', () => ({ LOAN_ACCOUNT_STATEMENT_TEMPLATE_KEY: 'loanStatement', getCustomTemplateTarget: () => null }))
vi.mock('@/lib/loanAccountStatement', () => ({ buildLoanAccountStatement: vi.fn() }))
vi.mock('@/ui/components', () => ({}))
vi.mock('@/ui/components/PrintFlow', () => ({ PrintFlow: () => null }))
vi.mock('./LoanAccountStatementPaymentPickerDialog', () => ({ LoanAccountStatementPaymentPickerDialog: () => null }))
vi.mock('./RecordLoanPaymentModal', () => ({ RecordLoanPaymentModal: () => null }))
vi.mock('react-i18next', async importOriginal => ({
    ...await importOriginal<typeof import('react-i18next')>(),
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))

import { LoanPaymentModalProvider } from './LoanPaymentModalProvider'
import { LoanAccountStatementPrintFlow } from './LoanAccountStatementPrintFlow'

describe('deferred loan data', () => {
    it('renders the workspace before reading either the loan list or a payment target', () => {
        const html = renderToStaticMarkup(<LoanPaymentModalProvider><main>Settings</main></LoanPaymentModalProvider>)

        expect(html).toBe('<main>Settings</main>')
        expect(useLoans).not.toHaveBeenCalled()
        expect(useLoanDetails).not.toHaveBeenCalled()
    })

    it('requests statement data only after the loan repayment picker opens', () => {
        const loan = { linkedPartyType: 'business_partner', linkedPartyId: 'partner-1' } as Loan
        const features = { print_lang: 'en' } as WorkspaceFeatures
        const renderStatement = (open: boolean) => renderToStaticMarkup(<LoanAccountStatementPrintFlow
            paymentPickerOpen={open} onPaymentPickerOpenChange={() => undefined} loan={loan} payments={[]}
            features={features} workspaceId="workspace-1" />)

        renderStatement(false)
        expect(usePartnerAccountStatement).toHaveBeenLastCalledWith(undefined, undefined, { type: 'allTime' })
        renderStatement(true)
        expect(usePartnerAccountStatement).toHaveBeenLastCalledWith('workspace-1', 'partner-1', { type: 'allTime' })
    })
})
