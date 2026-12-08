import { isTauri } from '@/lib/platform'

export async function downloadTextFile(fileName: string, content: string, mimeType: string): Promise<void> {
  if (isTauri()) {
    const { BaseDirectory, writeTextFile } = await import('@tauri-apps/plugin-fs')
    await writeTextFile(fileName, content, { baseDir: BaseDirectory.Download })
    return
  }

  const url = URL.createObjectURL(new Blob([content], { type: mimeType }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.hidden = true
  try {
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
