import { array, object, parse, string } from 'valibot'
import backend from '@/api/client'
import { BackendCommandError } from '@/app/runtime/errorPresentation'
import type { PluginInstanceAction } from '@/types/plugins'

const actionsSchema = object({
  actions: array(
    object({
      plugin_name: string(),
      action_ref: string(),
      label: string(),
    })
  ),
})

const resultSchema = object({ message: string() })

export const pluginInstanceActionsApi = {
  async list(): Promise<PluginInstanceAction[]> {
    const response = await backend.command('plugin_instance_actions_get', {})
    if (!response.success) throw new BackendCommandError(response, '读取实例插件操作失败')
    return parse(actionsSchema, response.data).actions
  },

  async run(action: PluginInstanceAction, gamePath: string, versionId: string): Promise<string> {
    const response = await backend.command('plugin_instance_action_run', {
      plugin_name: action.plugin_name,
      action_ref: action.action_ref,
      game_path: gamePath,
      version_id: versionId,
    })
    if (!response.success) throw new BackendCommandError(response, '执行实例插件操作失败')
    return parse(resultSchema, response.data).message
  },

  onStatusChanged(handler: (plugin?: string) => void) {
    return backend.on('plugin:status_changed', (event) => handler(event.plugin || event.name))
  },
}
