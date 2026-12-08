import { beginLoginStage, type LoginTraceOutcome } from './login'
import { beginStartupStage } from './startup'

export function beginWorkspaceLoadStage(
  stage: Parameters<typeof beginStartupStage>[0],
  layer: Parameters<typeof beginStartupStage>[1],
  options?: Parameters<typeof beginStartupStage>[2],
) {
  const endStartup = beginStartupStage(stage, layer, options)
  const endLogin = beginLoginStage(`crudDebugger.startup.stages.${stage}`, layer, options)
  if (!endStartup || !endLogin) return endStartup ?? endLogin
  return (outcome?: LoginTraceOutcome) => {
    endStartup(outcome)
    endLogin(outcome)
  }
}
