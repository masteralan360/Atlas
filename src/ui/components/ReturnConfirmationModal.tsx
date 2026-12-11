import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Gift, Loader2, RotateCcw } from 'lucide-react'
import { cn, formatNumericInput, parseFormattedNumber, sanitizeNumericInput } from '@/lib/utils'
import { isPositiveQuantity, roundQuantity } from '@/lib/quantity'
import type { PaymentAccount } from '@/local-db'
import { PaymentAccountSelector } from '@/ui/components/payments/PaymentAccountSelector'
import {
    DialogHeader,
    DialogTitle,
    DialogFooter,
    SmallDialog,
    SmallDialogContent,
    Button,
    Label,
    Textarea
} from '@/ui/components'

interface ReturnConfirmationModalProps {
    isOpen: boolean
    onClose: () => void
    onConfirm: (reason: string, quantities?: { paidQuantity: number; freeQuantity: number }) => Promise<boolean>
    title: string
    message: string
    isItemReturn?: boolean
    maxQuantity?: number
    maxFreeQuantity?: number
    itemName?: string
    quantityUnitLabel?: string
    freeQuantityUnitLabel?: string
    isProcessing?: boolean
    workspaceId?: string
    paymentAccount?: PaymentAccount | null
    onPaymentAccountChange?: (account: PaymentAccount | null) => void
    showPaymentAccount?: boolean
    cashDrawerOnly?: boolean
}

export function ReturnConfirmationModal({
    isOpen,
    onClose,
    onConfirm,
    title,
    message,
    isItemReturn = false,
    maxQuantity = 1,
    maxFreeQuantity = 0,
    itemName = '',
    quantityUnitLabel = '',
    freeQuantityUnitLabel = quantityUnitLabel,
    isProcessing = false,
    workspaceId,
    paymentAccount = null,
    onPaymentAccountChange,
    showPaymentAccount = false,
    cashDrawerOnly = false
}: ReturnConfirmationModalProps) {
    const { t } = useTranslation()
    const [step, setStep] = useState<'confirmation' | 'quantity' | 'reason'>('confirmation')
    const [selectedReason, setSelectedReason] = useState<string>('customer_returned')
    const [otherReason, setOtherReason] = useState('')
    const [paidReturnQuantity, setPaidReturnQuantity] = useState('')
    const [freeReturnQuantity, setFreeReturnQuantity] = useState('')
    const paidQuantityDescriptionId = useId()
    const freeQuantityDescriptionId = useId()
    const paidQuantity = paidReturnQuantity.trim() ? parseFormattedNumber(paidReturnQuantity) : 0
    const freeQuantity = freeReturnQuantity.trim() ? parseFormattedNumber(freeReturnQuantity) : 0
    const isOptionalQuantityValid = (value: string, parsedValue: number, maximum: number) => (
        value.trim() === '' || (isPositiveQuantity(parsedValue) && parsedValue <= maximum)
    )
    const isReturnQuantityValid = (maxQuantity <= 0 || isOptionalQuantityValid(paidReturnQuantity, paidQuantity, maxQuantity))
        && (maxFreeQuantity <= 0 || isOptionalQuantityValid(freeReturnQuantity, freeQuantity, maxFreeQuantity))
        && (isPositiveQuantity(paidQuantity) || isPositiveQuantity(freeQuantity))

    const returnReasons = [
        { value: 'customer_returned', label: t('sales.return.reasons.customerReturned') || 'Customer returned item' },
        { value: 'wrong_item', label: t('sales.return.reasons.wrongItem') || 'Wrong item sold' },
        { value: 'pricing_mistake', label: t('sales.return.reasons.pricingMistake') || 'Pricing mistake' },
        { value: 'damaged_product', label: t('sales.return.reasons.damagedProduct') || 'Damaged product' },
        { value: 'duplicate_sale', label: t('sales.return.reasons.duplicateSale') || 'Duplicate sale' },
        { value: 'other', label: t('sales.return.reasons.other') || 'Other' }
    ]

    const handleContinue = () => {
        if (isItemReturn) {
            setStep('quantity')
        } else {
            setStep('reason')
        }
    }

    const handleQuantityContinue = () => {
        if (!isReturnQuantityValid) {
            return
        }
        setStep('reason')
    }

    const handleReturnConfirm = async () => {
        if (isProcessing) return
        const finalReason = selectedReason === 'other' ? otherReason.trim() : selectedReason
        const completed = await onConfirm(
            finalReason,
            isItemReturn && isReturnQuantityValid
                ? { paidQuantity: roundQuantity(paidQuantity), freeQuantity: roundQuantity(freeQuantity) }
                : undefined
        )
        if (completed) handleClose()
    }

    const handleClose = () => {
        setStep('confirmation')
        setSelectedReason('customer_returned')
        setOtherReason('')
        setPaidReturnQuantity('')
        setFreeReturnQuantity('')
        onClose()
    }

    return (
        <SmallDialog open={isOpen} onOpenChange={(open) => { if (!open && !isProcessing) handleClose() }}>
            <SmallDialogContent className={cn(
                "max-w-xl w-[95vw] sm:w-full sm:max-w-xl max-h-[min(82vh,720px)] max-sm:max-h-[min(calc(var(--atlas-dialog-viewport-height)-var(--titlebar-height)-var(--safe-area-top)-var(--safe-area-bottom)-3rem),82vh)] overflow-y-auto shadow-2xl animate-in fade-in zoom-in duration-300",
                "rounded-[2rem] border-[3px] border-primary/50 bg-background/95 backdrop-blur-3xl"
            )}
            >
                <DialogHeader>
                    <DialogTitle className="text-xl font-black text-foreground tracking-tight flex items-center gap-2">
                        <RotateCcw className="w-5 h-5 text-primary" />
                        {title}
                    </DialogTitle>
                </DialogHeader>

                <div className="py-4">
                    {step === 'confirmation' && (
                        <div className="space-y-4">
                            <p className="text-base text-muted-foreground font-medium leading-relaxed">
                                {message}
                            </p>
                            {isItemReturn && itemName && (
                                <div className="bg-muted/50 p-4 rounded-2xl border border-border/50">
                                    <p className="text-sm font-bold text-foreground">
                                        {itemName}
                                    </p>
                                    {maxQuantity > 0 ? (
                                        <p className="text-xs text-muted-foreground">
                                            {t('orders.return.paidAvailable', { defaultValue: 'Paid available to return: {{quantity}}', quantity: formatNumericInput(String(maxQuantity)) })}{quantityUnitLabel ? ` ${quantityUnitLabel}` : ''}
                                        </p>
                                    ) : null}
                                    {maxFreeQuantity > 0 ? (
                                        <p className="text-xs text-muted-foreground">
                                            {t('orders.return.freeBonusAvailable', { defaultValue: 'Free bonus available to return: {{quantity}}', quantity: formatNumericInput(String(maxFreeQuantity)) })}{freeQuantityUnitLabel ? ` ${freeQuantityUnitLabel}` : ''}
                                        </p>
                                    ) : null}
                                </div>
                            )}
                            <DialogFooter className="flex flex-col sm:flex-row gap-3 pt-6">
                                <Button
                                    variant="ghost"
                                    onClick={handleClose}
                                    disabled={isProcessing}
                                    className="w-full sm:w-auto h-11 px-6 text-sm font-bold order-2 sm:order-1"
                                >
                                    {t('common.cancel') || 'Cancel'}
                                </Button>
                                <Button
                                    onClick={handleContinue}
                                    disabled={isProcessing}
                                    className="w-full sm:w-auto h-11 px-8 text-sm font-black shadow-lg shadow-primary/20 order-1 sm:order-2"
                                >
                                    {t('common.continue') || 'Continue'}
                                </Button>
                            </DialogFooter>
                        </div>
                    )}

                    {step === 'quantity' && (
                        <div className="space-y-6">
                            <div className="space-y-4">
                                <Label className="text-lg font-bold text-foreground block">
                                    {t('sales.return.selectQuantity', { item: itemName }) || `How many "${itemName}" would you like to return?`}
                                    <span className="ms-1 text-destructive" aria-hidden="true">*</span>
                                </Label>
                                {maxQuantity > 0 ? (
                                    <div className="flex flex-col gap-2">
                                        <Label htmlFor="paid-return-quantity" className="text-sm font-bold">
                                            {t('orders.return.paidQuantity', { defaultValue: 'Paid quantity' })}
                                        </Label>
                                        <div className="relative">
                                            <input
                                                id="paid-return-quantity"
                                                type="text"
                                                autoComplete="off"
                                                lang="en"
                                                inputMode="decimal"
                                                placeholder="0"
                                                value={paidReturnQuantity}
                                                autoFocus
                                                aria-describedby={paidQuantityDescriptionId}
                                                onChange={(event) => {
                                                    const sanitized = sanitizeNumericInput(event.target.value, { maxFractionDigits: 6 })
                                                    setPaidReturnQuantity(formatNumericInput(sanitized))
                                                }}
                                                className="w-full h-14 pl-5 pr-24 text-left text-xl font-black tabular-nums bg-muted/30 border-2 border-border/50 rounded-2xl focus:border-primary focus:ring-0 transition-all outline-none"
                                            />
                                            <div aria-hidden="true" className="pointer-events-none absolute right-6 top-1/2 -translate-y-1/2 whitespace-nowrap tabular-nums text-muted-foreground font-bold">
                                                / {formatNumericInput(String(maxQuantity))}
                                            </div>
                                        </div>
                                        <p id={paidQuantityDescriptionId} className="text-sm text-muted-foreground font-medium px-2">
                                            {t('sales.return.maxQuantity', { max: formatNumericInput(String(maxQuantity)) }) || `Maximum quantity: ${maxQuantity}`}{quantityUnitLabel ? ` ${quantityUnitLabel}` : ''}
                                        </p>
                                        <div className="flex gap-2">
                                            <Button type="button" variant="outline" size="sm" onClick={() => setPaidReturnQuantity(formatNumericInput(String(Math.min(1, maxQuantity))))} disabled={isProcessing} className="h-9 px-4 rounded-lg font-bold">1</Button>
                                            <Button type="button" variant="outline" size="sm" onClick={() => setPaidReturnQuantity(formatNumericInput(String(maxQuantity)))} disabled={isProcessing} className="h-9 px-4 rounded-lg font-bold">{t('common.all') || 'All'} ({formatNumericInput(String(maxQuantity))})</Button>
                                            {maxQuantity > 2 ? <Button type="button" variant="outline" size="sm" onClick={() => setPaidReturnQuantity(formatNumericInput(String(roundQuantity(maxQuantity / 2))))} disabled={isProcessing} className="h-9 px-4 rounded-lg font-bold">50%</Button> : null}
                                        </div>
                                    </div>
                                ) : null}
                                {maxFreeQuantity > 0 ? (
                                    <div className="flex flex-col gap-2 rounded-2xl border border-primary/20 bg-primary/5 p-3">
                                        <Label htmlFor="free-return-quantity" className="text-sm font-bold">
                                            <span className="inline-flex items-center gap-1.5"><Gift className="h-4 w-4 text-primary" aria-hidden="true" />{t('orders.details.freeBonus', { defaultValue: 'Free Bonus' })}</span>
                                        </Label>
                                        <div className="relative">
                                            <input
                                                id="free-return-quantity"
                                                type="text"
                                                autoComplete="off"
                                                lang="en"
                                                inputMode="decimal"
                                                placeholder="0"
                                                value={freeReturnQuantity}
                                                autoFocus={maxQuantity <= 0}
                                                aria-describedby={freeQuantityDescriptionId}
                                                onChange={(event) => {
                                                    const sanitized = sanitizeNumericInput(event.target.value, { maxFractionDigits: 6 })
                                                    setFreeReturnQuantity(formatNumericInput(sanitized))
                                                }}
                                                className="w-full h-14 pl-5 pr-24 text-left text-xl font-black tabular-nums bg-background border-2 border-border/50 rounded-2xl focus:border-primary focus:ring-0 transition-all outline-none"
                                            />
                                            <div aria-hidden="true" className="pointer-events-none absolute right-6 top-1/2 -translate-y-1/2 whitespace-nowrap tabular-nums text-muted-foreground font-bold">
                                                / {formatNumericInput(String(maxFreeQuantity))}
                                            </div>
                                        </div>
                                        <p id={freeQuantityDescriptionId} className="text-sm text-muted-foreground font-medium px-2">
                                            {t('sales.return.maxQuantity', { max: formatNumericInput(String(maxFreeQuantity)) }) || `Maximum quantity: ${maxFreeQuantity}`}{freeQuantityUnitLabel ? ` ${freeQuantityUnitLabel}` : ''}
                                        </p>
                                        <p className="text-xs text-muted-foreground">
                                            {t('orders.return.freeBonusRefundNote', { defaultValue: 'Returning free bonus items does not create a refund.' })}
                                        </p>
                                        <div className="flex gap-2">
                                            <Button type="button" variant="outline" size="sm" onClick={() => setFreeReturnQuantity(formatNumericInput(String(Math.min(1, maxFreeQuantity))))} disabled={isProcessing} className="h-9 px-4 rounded-lg font-bold">1</Button>
                                            <Button type="button" variant="outline" size="sm" onClick={() => setFreeReturnQuantity(formatNumericInput(String(maxFreeQuantity)))} disabled={isProcessing} className="h-9 px-4 rounded-lg font-bold">{t('common.all') || 'All'} ({formatNumericInput(String(maxFreeQuantity))})</Button>
                                            {maxFreeQuantity > 2 ? <Button type="button" variant="outline" size="sm" onClick={() => setFreeReturnQuantity(formatNumericInput(String(roundQuantity(maxFreeQuantity / 2))))} disabled={isProcessing} className="h-9 px-4 rounded-lg font-bold">50%</Button> : null}
                                        </div>
                                    </div>
                                ) : null}
                            </div>

                            <DialogFooter className="flex flex-col sm:flex-row gap-3 pt-6">
                                <Button
                                    variant="ghost"
                                    onClick={() => setStep('confirmation')}
                                    disabled={isProcessing}
                                    className="w-full sm:w-auto h-11 px-6 text-sm font-bold order-2 sm:order-1"
                                >
                                    {t('common.back') || 'Back'}
                                </Button>
                                <Button
                                    onClick={handleQuantityContinue}
                                    disabled={!isReturnQuantityValid || isProcessing}
                                    className="w-full sm:w-auto h-11 px-8 text-sm font-black shadow-lg shadow-primary/20 order-1 sm:order-2"
                                >
                                    {t('common.continue') || 'Continue'}
                                </Button>
                            </DialogFooter>
                        </div>
                    )}

                    {step === 'reason' && (
                        <div className="space-y-6">
                            <div className="space-y-4">
                                <Label className="text-lg font-bold text-foreground block">
                                    {t('sales.return.selectReason') || 'Specify reason for return'}
                                </Label>
                                <div className="grid grid-cols-1 gap-2">
                                    {returnReasons.map((reason) => (
                                        <label
                                            key={reason.value}
                                            className={cn(
                                                "flex items-center gap-3 p-3 rounded-2xl border-2 cursor-pointer transition-all",
                                                selectedReason === reason.value
                                                    ? "bg-primary/5 border-primary shadow-sm"
                                                    : "bg-muted/30 border-transparent hover:bg-muted/50 hover:border-border/50"
                                            )}
                                        >
                                            <input
                                                type="radio"
                                                name="returnReason"
                                                value={reason.value}
                                                checked={selectedReason === reason.value}
                                                onChange={(e) => setSelectedReason(e.target.value)}
                                                disabled={isProcessing}
                                                className="h-5 w-5 text-primary border-zinc-300 focus:ring-primary"
                                            />
                                            <span className="text-sm font-bold text-foreground">
                                                {reason.label}
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            </div>

                            {selectedReason === 'other' && (
                                <div className="space-y-2 animate-in slide-in-from-top-2 duration-300">
                                    <Label htmlFor="other-reason" className="text-sm font-bold text-foreground px-1">
                                        {t('sales.return.specifyReason') || 'Please specify:'}
                                    </Label>
                                    <Textarea
                                        id="other-reason"
                                        value={otherReason}
                                        onChange={(e) => setOtherReason(e.target.value)}
                                        disabled={isProcessing}
                                        placeholder={t('sales.return.reasonPlaceholder') || 'Enter details...'}
                                        className="rounded-2xl border-2 focus:border-primary transition-all resize-none min-h-[100px]"
                                        maxLength={100}
                                    />
                                </div>
                            )}

                            {showPaymentAccount && (!isItemReturn || paidQuantity > 0) && workspaceId && onPaymentAccountChange ? (
                                <PaymentAccountSelector
                                    workspaceId={workspaceId}
                                    value={paymentAccount?.id ?? null}
                                    onValueChange={onPaymentAccountChange}
                                    disabled={isProcessing}
                                    cashDrawerOnly={cashDrawerOnly}
                                />
                            ) : null}

                            <DialogFooter className="flex flex-col sm:flex-row gap-3 pt-6">
                                <Button
                                    variant="ghost"
                                    onClick={() => setStep(isItemReturn ? 'quantity' : 'confirmation')}
                                    disabled={isProcessing}
                                    className="w-full sm:w-auto h-11 px-6 text-sm font-bold order-2 sm:order-1"
                                >
                                    {t('common.back') || 'Back'}
                                </Button>
                                <Button
                                    onClick={handleReturnConfirm}
                                    disabled={isProcessing || (selectedReason === 'other' && !otherReason.trim()) || (isItemReturn && !isReturnQuantityValid)}
                                    className="w-full sm:w-auto h-11 px-8 text-sm font-black shadow-lg shadow-primary/20 order-1 sm:order-2"
                                >
                                    {isProcessing ? (
                                        <><Loader2 className="mr-2 h-4 w-4 animate-spin" />{t('orders.return.processing', { defaultValue: 'Returning…' })}</>
                                    ) : t('sales.return.confirmReturn') || 'Confirm Return'}
                                </Button>
                            </DialogFooter>
                        </div>
                    )}
                </div>
            </SmallDialogContent>
        </SmallDialog>
    )
}
