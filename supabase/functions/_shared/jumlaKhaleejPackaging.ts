export const DEFAULT_JUMLA_KHALEEJ_VIP_PACKAGING_FEE_IQD = 2_500
export const JUMLA_KHALEEJ_VIP_PACKAGING_FEE_ENV = 'JUMLA_KHALEEJ_VIP_PACKAGING_FEE_IQD'

export function getJumlaKhaleejVipPackagingFeeIqd() {
    const configuredValue = Deno.env.get(JUMLA_KHALEEJ_VIP_PACKAGING_FEE_ENV)?.trim()
    if (!configuredValue) return DEFAULT_JUMLA_KHALEEJ_VIP_PACKAGING_FEE_IQD

    const amount = Number(configuredValue)
    return Number.isSafeInteger(amount) && amount >= 0
        ? amount
        : DEFAULT_JUMLA_KHALEEJ_VIP_PACKAGING_FEE_IQD
}
