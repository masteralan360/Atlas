import { downloadTextFile } from '@/lib/downloadTextFile'
import type { CrudTraceSnapshot } from './trace'

function safeFilePart(value: string) {
  return value.replace(/[^a-z0-9_-]/gi, '-').slice(0, 80)
}

export function downloadCrudTrace(trace: CrudTraceSnapshot) {
  const exportedAt = new Date().toISOString()
  const timestamp = exportedAt.replace(/[:.]/g, '-')
  const fileName = `atlas-${trace.action}-${safeFilePart(trace.entityKey)}-${safeFilePart(trace.id)}-${timestamp}.json`
  const content = JSON.stringify({ ...trace, exportedAt }, null, 2)
  return downloadTextFile(fileName, content, 'application/json;charset=utf-8')
}
