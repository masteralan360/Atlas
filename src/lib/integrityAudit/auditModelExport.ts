import { downloadTextFile } from '@/lib/downloadTextFile'
import { buildIntegrityAuditModel } from './auditModel'
import type { IntegrityAuditResult } from './types'

function safeFilePart(value: string) {
  // eslint-disable-next-line no-control-regex -- Strip control characters that Windows filenames cannot contain.
  return value.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/\s+/g, '-').slice(0, 80) || 'transaction'
}

export async function downloadIntegrityAuditModel(result: IntegrityAuditResult): Promise<void> {
  const model = buildIntegrityAuditModel(result)
  const content = JSON.stringify(model, null, 2)
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const reference = safeFilePart(result.transactionNumber ?? result.transactionId)
  const fileName = `transaction-integrity-audit-${reference}-${timestamp}.json`

  await downloadTextFile(fileName, content, 'application/json;charset=utf-8')
}
