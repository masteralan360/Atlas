import {
    createContext,
    useContext,
    useEffect,
    useState,
    type ReactNode
} from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '@/auth'
import { db } from '@/local-db/database'
import { useLoanDetails } from '@/local-db/hooks'
import { AppDialog, AppDialogBody, AppDialogContent, AppDialogFooter, AppDialogHeader, AppDialogTitle, Button } from '@/ui/components'
import { RecordLoanPaymentModal } from './RecordLoanPaymentModal'

interface LoanPaymentModalContextValue {
    activeLoanId: string | null
    isPaymentModalOpen: boolean
    openLoanPayment: (loanId: string, options?: { installmentId?: string | null }) => void
    closeLoanPayment: () => void
}

const LoanPaymentModalContext = createContext<LoanPaymentModalContextValue | null>(null)

interface LoanPaymentTarget {
    workspaceId: string
    userId: string
    loanId: string
    installmentId: string | null
}

function SelectedLoanPayment({ target, onClose }: { target: LoanPaymentTarget; onClose: () => void }) {
    const { t } = useTranslation()
    const { workspaceId, loanId, installmentId } = target
    const { loan, isLoading, isCached, failed, retry } = useLoanDetails(workspaceId, loanId)
    const installment = useLiveQuery(async () => {
        if (!installmentId) return null
        const row = await db.loan_installments.get(installmentId)
        return row && !row.isDeleted && row.workspaceId === workspaceId && row.loanId === loanId ? row : null
    }, [workspaceId, loanId, installmentId])
    const handleOpenChange = (open: boolean) => {
        if (!open) onClose()
    }

    if (loan && (!installmentId || installment)) {
        return <RecordLoanPaymentModal isOpen onOpenChange={handleOpenChange} workspaceId={workspaceId}
            loan={loan} selectedInstallment={installment} isCached={isCached} />
    }

    const loading = isLoading || (Boolean(loan && installmentId) && installment === undefined)
    return <AppDialog open onOpenChange={handleOpenChange}>
        <AppDialogContent className="max-w-3xl">
            <AppDialogHeader>
                <AppDialogTitle>{t('loans.recordPayment')}</AppDialogTitle>
            </AppDialogHeader>
            <AppDialogBody>
                {loading ? (
                    <div role="status" className="flex items-center justify-center gap-2 py-6 text-muted-foreground">
                        <Loader2 className="size-4 animate-spin" aria-hidden="true" />{t('common.loading')}
                    </div>
                ) : (
                    <p role="alert" className="py-6 text-center text-muted-foreground">
                        {t(loan ? 'loans.messages.installmentNotFound' : failed ? 'loans.messages.detailsLoadFailed' : 'loans.messages.loanNotFound')}
                    </p>
                )}
            </AppDialogBody>
            <AppDialogFooter>
                <Button type="button" variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
                {failed && !loan && !loading && <Button type="button" onClick={() => void retry()}>{t('common.retry')}</Button>}
            </AppDialogFooter>
        </AppDialogContent>
    </AppDialog>
}

export function LoanPaymentModalProvider({ children }: { children: ReactNode }) {
    const { user } = useAuth()
    const workspaceId = user?.workspaceId
    const userId = user?.id
    const [target, setTarget] = useState<LoanPaymentTarget | null>(null)
    const activeTarget = target && target.workspaceId === workspaceId && target.userId === userId ? target : null

    useEffect(() => {
        setTarget(current => current?.workspaceId === workspaceId && current?.userId === userId ? current : null)
    }, [workspaceId, userId])

    const openLoanPayment = (loanId: string, options?: { installmentId?: string | null }) => {
        if (workspaceId && userId && loanId) {
            setTarget({ workspaceId, userId, loanId, installmentId: options?.installmentId ?? null })
        }
    }

    const closeLoanPayment = () => setTarget(null)

    return (
        <LoanPaymentModalContext.Provider
            value={{
                activeLoanId: activeTarget?.loanId ?? null,
                isPaymentModalOpen: Boolean(activeTarget),
                openLoanPayment,
                closeLoanPayment
            }}
        >
            {children}
            {activeTarget && (
                <SelectedLoanPayment key={`${activeTarget.loanId}:${activeTarget.installmentId ?? ''}`} target={activeTarget} onClose={closeLoanPayment} />
            )}
        </LoanPaymentModalContext.Provider>
    )
}

export function useLoanPaymentModal() {
    const context = useContext(LoanPaymentModalContext)
    if (!context) {
        throw new Error('useLoanPaymentModal must be used within LoanPaymentModalProvider')
    }

    return context
}
