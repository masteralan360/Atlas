import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, CheckCircle2, Database, Download, Loader2, RefreshCw, X } from 'lucide-react'
import { Button } from '@/ui/components/button'
import {
  AppDialog, AppDialogBody, AppDialogContent, AppDialogFooter, AppDialogHeader,
  AppDialogTitle, AppDialogDescription, Card, CardContent, CardDescription, CardHeader, CardTitle,
} from '@/ui/components'
import {
  countWorkspaceExportPending, createWorkspaceExport, downloadWorkspaceExport, releaseWorkspaceExport,
  discardWorkspaceExportResume, loadWorkspaceExportResume, WorkspaceExportInterrupted, WorkspaceExportLimit, type ExportProgress,
} from '@/workspace/export/workspaceSqliteExport'
import type { ExportWorkspaceMode, WorkspaceExportSnapshot } from '@/workspace/export/workspaceSqliteExportTypes'
import { startCrudTrace } from '@/dev/crud-debugger/trace'

type State = 'idle' | 'options' | 'pending' | 'review' | 'running' | 'failed' | 'interrupted' | 'limit' | 'complete'

export function WorkspaceSqliteExportCard({ workspaceId, workspaceName, userId, sync }: {
  workspaceId: string
  workspaceName: string
  userId: string
  sync: () => Promise<void>
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<State>('idle')
  const [changeMode, setChangeMode] = useState(false)
  const [exportMode, setExportMode] = useState<ExportWorkspaceMode>('local')
  const selectedMode = changeMode ? exportMode : null
  const [pending, setPending] = useState(0)
  const [progress, setProgress] = useState<ExportProgress>({ phase: 'checking', completed: 0, total: 0 })
  const [excluded, setExcluded] = useState<string[]>([])
  const [lastDownload, setLastDownload] = useState(() => localStorage.getItem(`atlas_sqlite_export:${workspaceId}`))
  const controller = useRef<AbortController>()
  const snapshot = useRef<WorkspaceExportSnapshot>()
  const resume = useRef<Awaited<ReturnType<typeof loadWorkspaceExportResume>>>()
  const busy = useRef(false)
  const trace = useRef<ReturnType<typeof startCrudTrace>>()
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      controller.current?.abort()
      trace.current?.finish('cancelled')
      trace.current = undefined
      if (resume.current) void discardWorkspaceExportResume(workspaceId, userId)
      if (snapshot.current) void releaseWorkspaceExport(snapshot.current.id)
    }
  }, [workspaceId, userId])

  async function release(downloaded = false) {
    const current = snapshot.current
    snapshot.current = undefined
    if (resume.current) {
      resume.current = undefined
      await discardWorkspaceExportResume(workspaceId, userId)
    }
    if (current) await releaseWorkspaceExport(current.id, downloaded)
  }

  function finishTrace(status: 'success' | 'failure' | 'cancelled') {
    trace.current?.finish(status)
    trace.current = undefined
  }

  async function write(current: WorkspaceExportSnapshot, signal: AbortSignal) {
    if (await countWorkspaceExportPending(workspaceId)) {
      if (mounted.current) {
        setPending(await countWorkspaceExportPending(workspaceId))
        setState('pending')
      }
      finishTrace('cancelled')
      await release()
      return
    }
    let downloaded = false
    try {
      const saved = await downloadWorkspaceExport(current, workspaceName, userId, signal, (next) => {
        if (mounted.current) setProgress(next)
      }, resume.current, trace.current, selectedMode)
      downloaded = saved
      if (mounted.current) {
        if (saved) {
          const now = new Date().toISOString()
          localStorage.setItem(`atlas_sqlite_export:${workspaceId}`, now)
          setLastDownload(now)
          setState('complete')
        } else setOpen(false)
      }
      finishTrace(saved ? 'success' : 'cancelled')
    } catch (error) {
      finishTrace(controller.current?.signal.aborted ? 'cancelled' : 'failure')
      if (error instanceof WorkspaceExportInterrupted) {
        snapshot.current = undefined
        resume.current = undefined
      }
      throw error
    } finally { await release(downloaded) }
  }

  async function start(syncFirst = false) {
    if (busy.current) return
    busy.current = true
    controller.current?.abort()
    const next = new AbortController()
    controller.current = next
    finishTrace('cancelled')
    trace.current = startCrudTrace({ action: 'read', entityKey: 'workspaceSqliteExport', workspaceId })
    setOpen(true)
    setState('running')
    setProgress({ phase: 'checking', completed: 0, total: 0 })
    try {
      await release()
      if (syncFirst) await sync()
      const check = () => countWorkspaceExportPending(workspaceId)
      const count = trace.current ? await trace.current.handle.measure('settings.workspaceSqliteExport.phase_checking', 'data', check) : await check()
      if (next.signal.aborted) { finishTrace('cancelled'); setOpen(false); return }
      if (count) { setPending(count); setState('pending'); finishTrace('cancelled'); return }
      setProgress({ phase: 'snapshot', completed: 0, total: 0 })
      resume.current = await loadWorkspaceExportResume(workspaceId, userId, selectedMode)
      const create = () => createWorkspaceExport(workspaceId, next.signal)
      const current = resume.current?.snapshot ?? (trace.current
        ? await trace.current.handle.measure('settings.workspaceSqliteExport.phase_snapshot', 'network', create)
        : await create())
      snapshot.current = current
      if (next.signal.aborted || !mounted.current) {
        finishTrace('cancelled')
        await release()
        if (mounted.current) setOpen(false)
        return
      }
      const omitted = current.manifest.filter((entry) => entry.availability === 'unavailable').map((entry) => entry.entityType)
      setExcluded(omitted)
      if (omitted.length) { setState('review'); return }
      await write(current, next.signal)
    } catch (error) {
      finishTrace(next.signal.aborted ? 'cancelled' : 'failure')
      await release()
      if (mounted.current) {
        if (next.signal.aborted) setOpen(false)
        else setState(error instanceof WorkspaceExportInterrupted ? 'interrupted' : error instanceof WorkspaceExportLimit ? 'limit' : 'failed')
      }
    } finally { busy.current = false }
  }

  async function continueExport() {
    if (busy.current || !snapshot.current || !controller.current) return
    busy.current = true
    setState('running')
    try { await write(snapshot.current, controller.current.signal) }
    catch (error) {
      finishTrace(controller.current?.signal.aborted ? 'cancelled' : 'failure')
      await release()
      if (mounted.current) {
        if (controller.current?.signal.aborted) setOpen(false)
        else setState(error instanceof WorkspaceExportInterrupted ? 'interrupted' : error instanceof WorkspaceExportLimit ? 'limit' : 'failed')
      }
    } finally { busy.current = false }
  }

  function close() {
    if (busy.current) return
    controller.current?.abort()
    finishTrace('cancelled')
    void release()
    setOpen(false)
    setState('idle')
  }

  async function discard() {
    if (busy.current) return
    busy.current = true
    setState('running')
    setProgress({ phase: 'checking', completed: 0, total: 0 })
    try { await discardWorkspaceExportResume(workspaceId, userId) }
    finally { busy.current = false; close() }
  }

  return <>
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Database className="h-5 w-5 text-primary" />{t('settings.workspaceSqliteExport.title')}</CardTitle>
        <CardDescription>{t('settings.workspaceSqliteExport.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">{t('settings.workspaceSqliteExport.security')}</p>
        <p className="text-sm text-muted-foreground">{t('settings.workspaceSqliteExport.scope')}</p>
        {lastDownload && <p className="text-sm text-muted-foreground">{t('settings.workspaceSqliteExport.last', { date: new Date(lastDownload).toLocaleString() })}</p>}
        <Button onClick={() => { setChangeMode(false); setExportMode('local'); setState('options'); setOpen(true) }} disabled={open}><Download className="me-2 h-4 w-4" />{t('settings.workspaceSqliteExport.download')}</Button>
      </CardContent>
    </Card>
    <AppDialog open={open} onOpenChange={(value) => { if (!value) close() }}>
      <AppDialogContent className="max-w-xl" showCloseButton={state !== 'running'}
        onEscapeKeyDown={(event) => { if (state === 'running') event.preventDefault() }}
        onInteractOutside={(event) => { if (state === 'running') event.preventDefault() }}>
        <AppDialogHeader>
          <AppDialogTitle className="flex items-center gap-2"><Database className="h-5 w-5" />{t('settings.workspaceSqliteExport.title')}</AppDialogTitle>
          <AppDialogDescription>{t('settings.workspaceSqliteExport.description')}</AppDialogDescription>
        </AppDialogHeader>
        <AppDialogBody className="space-y-4">
          {state === 'options' && <div className="space-y-3">
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={changeMode} onChange={(event) => setChangeMode(event.target.checked)} />
              {t('settings.workspaceSqliteExport.changeMode')}
            </label>
            <p className="text-sm text-muted-foreground">{t('settings.workspaceSqliteExport.modeNote')}</p>
            {changeMode && <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium">{t('settings.workspaceSqliteExport.exportMode')} *</legend>
              {(['cloud', 'hybrid', 'local'] as const).map((mode) => <label key={mode} className="flex items-center gap-2 text-sm">
                <input type="radio" name="workspace-export-mode" value={mode} checked={exportMode === mode} onChange={() => setExportMode(mode)} />
                {t(`settings.workspaceSqliteExport.mode_${mode}`)}
              </label>)}
            </fieldset>}
          </div>}
          {state === 'running' && <>
            <div className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{t(`settings.workspaceSqliteExport.phase_${progress.phase}`)}</div>
            {progress.phase === 'downloading' && <div className="space-y-2">
              <progress className="w-full" value={progress.completed} max={Math.max(1, progress.total)} />
              <p className="text-sm text-muted-foreground">{t('settings.workspaceSqliteExport.count', { completed: progress.completed, total: progress.total })}</p>
            </div>}
          </>}
          {state === 'pending' && <p className="flex items-start gap-2 text-sm"><AlertTriangle className="h-5 w-5 shrink-0 text-amber-500" />{t('settings.workspaceSqliteExport.pending', { count: pending })}</p>}
          {state === 'review' && <div className="space-y-2">
            <p className="flex items-start gap-2 text-sm"><AlertTriangle className="h-5 w-5 shrink-0 text-amber-500" />{t('settings.workspaceSqliteExport.omitted')}</p>
            <details className="text-sm"><summary className="cursor-pointer">{t('settings.workspaceSqliteExport.showOmitted')}</summary>
              <ul className="mt-2 max-h-48 overflow-auto font-mono text-xs">{excluded.map((name) => <li key={name}>{name}</li>)}</ul>
            </details>
          </div>}
          {state === 'failed' && <p className="text-sm text-destructive">{t('settings.workspaceSqliteExport.failed')}</p>}
          {state === 'interrupted' && <p className="text-sm text-muted-foreground">{t('settings.workspaceSqliteExport.interrupted')}</p>}
          {state === 'limit' && <p className="text-sm text-muted-foreground">{t('settings.workspaceSqliteExport.limit')}</p>}
          {state === 'complete' && <p className="flex items-center gap-2 text-sm"><CheckCircle2 className="h-5 w-5 text-green-600" />{t('settings.workspaceSqliteExport.complete')}</p>}
        </AppDialogBody>
        <AppDialogFooter>
          {state === 'running' ? <Button variant="outline" disabled={progress.phase === 'saving'}
            onClick={() => controller.current?.abort()}><X className="me-2 h-4 w-4" />{t('common.cancel')}</Button> : <>
            <Button variant="outline" onClick={close}>{t('common.close')}</Button>
            {state === 'options' && <Button onClick={() => void start()}><Download className="me-2 h-4 w-4" />{t('settings.workspaceSqliteExport.download')}</Button>}
            {state === 'pending' && <Button onClick={() => void start(true)}><RefreshCw className="me-2 h-4 w-4" />{t('settings.syncNow')}</Button>}
            {state === 'review' && <Button onClick={() => void continueExport()}><Download className="me-2 h-4 w-4" />{t('settings.workspaceSqliteExport.continue')}</Button>}
            {(state === 'failed' || state === 'interrupted') && <Button onClick={() => void start()}><RefreshCw className="me-2 h-4 w-4" />{t('settings.workspaceSqliteExport.retry')}</Button>}
            {state === 'interrupted' && <Button variant="outline" onClick={() => void discard()}>
              <X className="me-2 h-4 w-4" />{t('settings.workspaceSqliteExport.discard')}</Button>}
          </>}
        </AppDialogFooter>
      </AppDialogContent>
    </AppDialog>
  </>
}
