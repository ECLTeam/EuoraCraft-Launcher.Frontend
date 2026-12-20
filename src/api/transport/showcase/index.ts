import type { LittleSkinLoginSnapshot, MinecraftAccount, WardrobeItem } from '@/types/accounts'
import type { ApiResponse, BackendEvents } from '@/types/api'
import type { InstallationSnapshot } from '@/types/installation'
import type { CrashAnalysisResult, GameInstance, GameResource, VersionRunStats } from '@/types/instances'
import type { ApplicationOperation } from '@/types/operations'
import type { PluginInfo } from '@/types/plugins'
import { loadShowcaseConfig, persistShowcaseConfig } from './configPersistence'
import {
  createShowcaseAccount,
  makeShowcaseWorldBackups,
  showcaseInstanceMods,
  showcaseAccounts,
  showcaseAuthlibServers,
  showcaseConfig,
  showcaseGameOptions,
  showcaseAnnouncements,
  showcaseLoaderVersions,
  showcaseMods,
  showcasePlugins,
  showcaseResources,
  showcaseScannedVersions,
  showcaseScreenshots,
  showcaseJavaInventory,
  showcaseFilesetItems,
  showcaseSearchItemsByType,
  showcaseServers,
  showcaseSchematicPreview,
  showcaseWorlds,
  showcaseVersionCatalog,
} from './fixtures'
import type { BackendTransport } from '../types'

type EventHandler = (payload: unknown) => void

function success<T>(data?: T): ApiResponse<T> {
  return {
    success: true,
    ...(data === undefined ? {} : { data }),
    timestamp: Date.now(),
  }
}

function failure(message: string, errorCode: string): ApiResponse<never> {
  return { success: false, message, errorCode, timestamp: Date.now() }
}

function getPayload(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
}

function cloneConfigData<T>(value: T): T {
  if (value === undefined) return value
  return JSON.parse(JSON.stringify(value)) as T
}

function wait(duration = 90): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, duration))
}

export function createShowcaseTransport(): BackendTransport {
  const listeners = new Map<string, Set<EventHandler>>()
  const config = loadShowcaseConfig(showcaseConfig)
  const accounts = structuredClone(showcaseAccounts)
  const plugins = structuredClone(showcasePlugins)
  let instanceActionRef = 'a'.repeat(32)
  const pluginSettings = new Map<string, { revision: number; values: Record<string, unknown> }>()
  const wardrobe: WardrobeItem[] = []
  const littleSkinAuthorized = new Set<string>()
  const littleSkinWorn = new Map<string, { pid: number; name: string; tid_skin: number; tid_cape: number }>()
  let littleSkinSession: LittleSkinLoginSnapshot | null = null
  let littleSkinStartedAt = 0
  const runningInstances: GameInstance[] = []
  const versionStats = new Map<string, VersionRunStats>()
  // 实例工作区可变状态：存档 / 备份 / 截图 / 服务器 / 资源
  const worlds = structuredClone(showcaseWorlds)
  const worldBackups = new Map<
    string,
    { id: string; createdAt?: string; locked: boolean; automatic: boolean; size: number }[]
  >(showcaseWorlds.map((world, index) => [world.id, makeShowcaseWorldBackups(index)]))
  const servers = structuredClone(showcaseServers)
  const screenshots = structuredClone(showcaseScreenshots)
  // 文件集演示状态：与真实服务一样按条目增删改，预览环境可操作改名与删除
  const filesetItems = structuredClone(showcaseFilesetItems)
  const filesetAssets: Record<string, string> = {
    'fileset-alex': `${import.meta.env.BASE_URL}img/skins/Alex.png`,
    'fileset-steve': `${import.meta.env.BASE_URL}img/skins/Steve.png`,
    'fileset-sunny': `${import.meta.env.BASE_URL}img/skins/Sunny.png`,
  }
  const resources: Record<string, GameResource[]> = structuredClone(showcaseResources)
  let packVersionName = 'Showcase Pack'
  let packExcludedCount = 0
  let packSource = 'local'
  const packPreparationId = 'c'.repeat(32)
  const packPrepareOperationId = 'a'.repeat(32)
  const packInstallOperationId = 'b'.repeat(32)
  const exportOperations = new Map<string, ApplicationOperation>()

  /** 演示用已完成操作（GameOperation 消费方期待可直接完成的任务） */
  const demoOperation = (kind: string) => ({
    operationId: `showcase-${kind}-${Date.now()}`,
    kind,
    status: 'completed' as const,
    percent: 100,
    message: '展示模式操作已即时完成',
  })
  const showcaseCrashReport: CrashAnalysisResult = {
    reportId: '5c0a5eca5e0a4eaf8f465ad0f42d89b1',
    versionId: 'Showcase-1.21.5-Fabric',
    exitCode: 1,
    detectedBy: ['exit_code', 'crash_log'],
    reasons: [
      {
        code: 'mod.missing_dependency',
        confidence: 'certain',
        evidence: ['Mod example-addon depends on example-lib 2.0 or newer, which is missing'],
        parameters: { files: ['example-addon.jar'] },
      },
      {
        code: 'mod.mixin_failure',
        confidence: 'likely',
        evidence: ['Mixin apply failed example-addon.mixins.json:ClientMixin'],
        parameters: {},
      },
    ],
    sourceFiles: ['game-output.log', 'latest.log'],
    hasOutput: true,
  }

  const emit = <E extends keyof BackendEvents>(event: E, payload: BackendEvents[E]) => {
    for (const handler of listeners.get(event) ?? []) handler(payload)
  }

  const emitInstallProgress = (taskId: string) => {
    const stageIds = ['resolve_metadata', 'check_resources', 'download_game_files', 'finalize_install'] as const
    const events = [0, 1, 2, 2, 3, 4]
    events.forEach((current, revision) => {
      setTimeout(
        () => {
          const completed = current === 4
          const installation: InstallationSnapshot = {
            revision,
            status: completed ? 'completed' : 'running',
            cancellationRequested: false,
            currentStageId: stageIds[Math.min(current, 3)]!,
            errorCode: null,
            message: '',
            stages: stageIds.map((id, index) => ({
              id,
              status: completed || index < current ? 'completed' : index === current ? 'running' : 'pending',
              action: id === 'download_game_files' ? 'downloading' : 'working',
              progress: {
                unit: id === 'download_game_files' ? 'bytes' : 'unknown',
                completed: (revision === 2 ? 48 : 236) * 1024 * 1024,
                total: id === 'download_game_files' ? 400 * 1024 * 1024 : null,
              },
              download:
                id === 'download_game_files'
                  ? {
                      completedFiles: revision === 2 ? 6 : 31,
                      totalFiles: 50,
                      transferredBytes: (revision === 2 ? 48 : 236) * 1024 * 1024,
                      speedBytesPerSecond: index === current ? 8 * 1024 * 1024 : 0,
                    }
                  : null,
              startedAt: Date.now(),
              updatedAt: Date.now(),
            })),
          }
          emit('game:install_progress', { kind: 'installation', task_id: taskId, installation })
        },
        480 * (revision + 1)
      )
    })
  }

  const emitLaunchProgress = () => {
    const steps: BackendEvents['game:launch_progress'][] = [
      { phase: 'preparing', message: '正在准备展示实例', percent: 3 },
      { phase: 'microsoft_token', message: '正在检查正版登录令牌，过期时将自动刷新', percent: 7 },
      { phase: 'account_ready', message: '正版登录令牌已就绪', percent: 17 },
      { phase: 'checking', message: '正在检查游戏文件', percent: 25 },
      { phase: 'files_checked', message: '游戏文件检查完成', percent: 55 },
      { phase: 'building_args', message: '正在生成启动参数', percent: 72 },
      { phase: 'launching', message: '正在启动展示实例', percent: 97 },
      { phase: 'launched', message: '展示实例已启动', percent: 100 },
    ]
    steps.forEach((step, index) => setTimeout(() => emit('game:launch_progress', step), 220 * (index + 1)))
  }

  const setCurrentAccount = (accountId: string) => {
    let current: MinecraftAccount | null = null
    accounts.accounts.forEach((account) => {
      account.isCurrent = account.id === accountId
      if (account.isCurrent) current = account
    })
    accounts.current = current
    emit('accounts_changed', { ...structuredClone(accounts), textureInvalidatedAccountIds: [] })
  }

  const updatePluginStatus = (name: string, status: string) => {
    const plugin = plugins.find((item) => item.name === name)
    if (!plugin) return
    plugin.status = status
    if (name === 'showcase-dashboard' && status === 'enabled') {
      instanceActionRef = crypto.randomUUID().replaceAll('-', '')
    }
    emit('plugin:status_changed', { name, action: status, result: 'success' })
  }

  const invoke = async (command: string, rawPayload: unknown): Promise<ApiResponse<unknown>> => {
    await wait()
    const payload = getPayload(rawPayload)

    switch (command) {
      case 'window_open':
        return failure('展示模式使用同页主题控制台', 'WINDOW_NATIVE_UNAVAILABLE')
      case 'window_list':
        return success([])
      case 'window_focus':
      case 'window_close':
        return success()
      case 'system_ping':
        return success({ status: 'ok', message: 'Showcase Transport 已连接' })
      case 'system_memory':
        return success({ totalMb: 32768, usedMb: 8192, freeMb: 24576, percentUsed: 25 })
      case 'frontend_ready':
        return success()
      case 'debug_reset_launcher_data':
        return success({
          action: 'reset_launcher_data',
          restart_required: true,
          targets: ['setting.json', 'info_card.json', 'notice.json'],
        })
      case 'debug_clear_plugins':
        return success({
          action: 'clear_plugins',
          restart_required: true,
          targets: ['plugins', 'plugin_config'],
        })
      case 'settings_get': {
        if (typeof payload.section === 'string') return success(structuredClone(config[payload.section]))
        if (Array.isArray(payload.sections)) {
          return success(
            Object.fromEntries(
              payload.sections.map((section) => [String(section), structuredClone(config[String(section)])])
            )
          )
        }
        return success(structuredClone(config))
      }
      case 'settings_set':
        config[String(payload.section)] = cloneConfigData(payload.data)
        persistShowcaseConfig(config)
        return success()
      case 'settings_download_patch': {
        const previous = config.download as Record<string, unknown>
        const next = { ...previous, ...cloneConfigData(payload) } as Record<string, unknown>
        for (const field of ['resourceInstallCache', 'resourceSaveDirectories']) {
          if (payload[field]) next[field] = { ...((previous[field] as object) ?? {}), ...(payload[field] as object) }
        }
        config.download = next
        persistShowcaseConfig(config)
        return success(structuredClone(next))
      }
      case 'game_java_inventory':
        return success(structuredClone(showcaseJavaInventory))
      case 'game_java_set_enabled': {
        const runtime = showcaseJavaInventory.runtimes.find((item) => item.runtimeId === payload.runtime_id)
        if (runtime) runtime.isEnabled = payload.is_enabled === true
        return success(structuredClone(showcaseJavaInventory))
      }
      case 'game_java_forget':
      case 'game_java_remove':
        return success(structuredClone(showcaseJavaInventory))
      case 'game_java_scan':
        return success([
          {
            path: 'Showcase/Java/bin/javaw.exe',
            version: '21.0.7',
            major_version: 21,
            java_type: 'OpenJDK',
            arch: 'x64',
            sources: ['showcase'],
          },
        ])
      case 'game_versions':
        if (payload.classified) return success(structuredClone(showcaseVersionCatalog))
        return success(
          showcaseVersionCatalog.all.map((item) => ({
            ...item,
            time: item.releaseTime,
            url: 'showcase://version',
          }))
        )
      case 'game_loader_versions':
        return success(structuredClone(showcaseLoaderVersions[`${String(payload.loader)}_versions`] ?? []))
      case 'game_scan':
        return success(structuredClone(showcaseScannedVersions))
      case 'game_install': {
        const taskId = String(payload.task_id ?? `showcase-install-${Date.now()}`)
        const versionId = String(payload.version_id)
        emitInstallProgress(taskId)
        return success({
          taskId,
          versionId,
          versionName: String(payload.version_name || versionId),
        })
      }
      case 'game_uninstall':
        return success()
      case 'accounts_list':
        return success(structuredClone(accounts))
      case 'accounts_current':
        return success(structuredClone(accounts.current))
      case 'accounts_add_offline': {
        const account = createShowcaseAccount(
          String(payload.username || 'ShowcasePlayer'),
          'offline',
          typeof payload.uuid === 'string' && payload.uuid ? payload.uuid : undefined
        )
        accounts.accounts.push(account)
        setCurrentAccount(account.id)
        return success(structuredClone(account))
      }
      case 'accounts_preview_offline_uuid': {
        const username = String(payload.username || 'ShowcasePlayer')
        return success({
          player_name: username,
          uuid: `showcase-${username.toLowerCase().replace(/\s+/g, '-')}`,
        })
      }
      case 'accounts_add_authlib': {
        const account = createShowcaseAccount(String(payload.email || 'AuthlibPlayer'), 'authlib')
        account.auth_server = String(payload.server_url || '')
        accounts.accounts.push(account)
        setCurrentAccount(account.id)
        return success(structuredClone(account))
      }
      case 'accounts_select_authlib_profile':
        return success(structuredClone(accounts.current))
      case 'authlib_resolve_server':
        return success(String(payload.server_url || ''))
      case 'accounts_switch':
        setCurrentAccount(String(payload.account_id))
        return success()
      case 'accounts_remove': {
        const index = accounts.accounts.findIndex((item) => item.id === payload.account_id)
        if (index >= 0) accounts.accounts.splice(index, 1)
        setCurrentAccount(accounts.accounts[0]?.id ?? '')
        return success()
      }
      case 'accounts_refresh_profile':
        emit('accounts_changed', {
          ...structuredClone(accounts),
          textureInvalidatedAccountIds: [String(payload.account_id)],
        })
        return success()
      case 'accounts_texture_urls': {
        const account = accounts.accounts.find((item) => item.id === payload.account_id)
        if (account?.type === 'microsoft') return success({ skinUrl: account.skinUrl, skinModel: 'slim' })
        return success({ skinUrl: account?.skinUrl })
      }
      case 'wardrobe_list':
        return success(structuredClone(wardrobe))
      case 'wardrobe_import_littleskin_texture':
      case 'wardrobe_sync_account_texture': {
        const kind = payload.kind === 'cape' ? 'cape' : 'skin'
        let item = wardrobe.find((candidate) => candidate.kind === kind)
        const deduplicated = Boolean(item)
        if (!item) {
          item = {
            id: `showcase-account-${kind}`,
            kind,
            name: 'CloudMaple685 当前皮肤',
            model: kind === 'skin' ? 'classic' : null,
            favorite: false,
            width: 64,
            height: kind === 'skin' ? 64 : 32,
            byteSize: 1024,
            sha256: 'showcase-account-skin',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
          wardrobe.unshift(item)
        }
        return success({ item: structuredClone(item), deduplicated })
      }
      case 'wardrobe_import': {
        const kind = payload.kind === 'cape' ? 'cape' : 'skin'
        const item: WardrobeItem = {
          id: `showcase-${Date.now()}`,
          kind,
          name: kind === 'skin' ? 'Showcase Skin' : 'Showcase Cape',
          model: kind === 'skin' ? 'classic' : null,
          favorite: false,
          width: 64,
          height: kind === 'skin' ? 64 : 32,
          byteSize: 1024,
          sha256: 'showcase',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
        wardrobe.unshift(item)
        return success({ item: structuredClone(item), deduplicated: false })
      }
      case 'wardrobe_update': {
        const item = wardrobe.find((candidate) => candidate.id === payload.item_id)
        if (item) {
          if (typeof payload.name === 'string') item.name = payload.name
          if (payload.model === 'classic' || payload.model === 'slim') item.model = payload.model
          if (typeof payload.favorite === 'boolean') item.favorite = payload.favorite
        }
        return success(structuredClone(item))
      }
      case 'wardrobe_delete': {
        const index = wardrobe.findIndex((item) => item.id === payload.item_id)
        if (index >= 0) wardrobe.splice(index, 1)
        return success()
      }
      case 'fileset_list':
        return success(structuredClone(filesetItems))
      case 'fileset_import':
        return success({ imported: [], duplicated: [], failed: [] })
      case 'fileset_delete': {
        const targets = new Set((getPayload(payload).item_ids as string[] | undefined) ?? [])
        const deleted = filesetItems.filter((item) => targets.has(item.id)).map((item) => item.id)
        for (const id of deleted) {
          const index = filesetItems.findIndex((item) => item.id === id)
          if (index >= 0) filesetItems.splice(index, 1)
        }
        return success({ deleted, inUse: [] })
      }
      case 'fileset_rename': {
        const body = getPayload(payload)
        const target = filesetItems.find((item) => item.id === body.item_id)
        if (!target) return failure('文件集条目不存在', 'fileset_not_found')
        target.name = String(body.name ?? target.name)
        target.updatedAt = new Date().toISOString()
        return success(structuredClone(target))
      }
      case 'fileset_resolve':
      case 'fileset_thumbnail': {
        const body = getPayload(payload)
        const target = filesetItems.find((item) => item.id === body.item_id)
        if (!target) return success(null)
        // 演示环境没有真实视频文件，视频条目返回空地址，界面回落到占位图标。
        const url = filesetAssets[target.id] ?? ''
        if (command === 'fileset_resolve') {
          return success({ path: `Showcase/.ecl/filesets/${target.id}${target.extension}`, url, kind: target.kind })
        }
        return success({ path: null, url: target.kind === 'image' ? url : null })
      }
      case 'wardrobe_texture':
        return success({ dataUrl: `${import.meta.env.BASE_URL}img/skins/Alex.png`, mime: 'image/png' as const })
      case 'wardrobe_export':
        return success({ path: 'C:\\Users\\Player\\skin.png' })
      case 'wardrobe_apply_skin':
      case 'microsoft_reset_skin':
      case 'microsoft_set_cape':
      case 'microsoft_reset_cape':
        emit('accounts_changed', {
          ...structuredClone(accounts),
          textureInvalidatedAccountIds: [String(payload.account_id)],
        })
        return success(structuredClone(accounts.accounts.find((item) => item.id === payload.account_id)))
      case 'accounts_littleskin_management': {
        const id = String(payload.account_id)
        const player = littleSkinWorn.get(id) ?? { pid: 1, name: 'LittleSkinPlayer', tid_skin: 0, tid_cape: 0 }
        littleSkinWorn.set(id, player)
        return success({
          needs_authorization: !littleSkinAuthorized.has(id),
          player: littleSkinAuthorized.has(id) ? structuredClone(player) : null,
        })
      }
      case 'accounts_littleskin_closet':
        if (!littleSkinAuthorized.has(String(payload.account_id)))
          return failure('Additional authorization required', 'LITTLESKIN_PERMISSION_REQUIRED')
        return success({
          current_page: Number(payload.page),
          last_page: 1,
          total: payload.kind === 'skin' ? 1 : 0,
          data:
            payload.kind === 'skin'
              ? [
                  {
                    tid: 923711,
                    name: 'LittleSkin Demo',
                    type: 'steve',
                    hash: '5268e954863f30b007bc69be08bf214d82e415c565eca92c5d838ae8f2a11092',
                  },
                ]
              : [],
        })
      case 'accounts_littleskin_set_texture':
      case 'accounts_littleskin_reset_texture': {
        const id = String(payload.account_id)
        if (!littleSkinAuthorized.has(id))
          return failure('Additional authorization required', 'LITTLESKIN_PERMISSION_REQUIRED')
        const player = littleSkinWorn.get(id) ?? { pid: 1, name: 'LittleSkinPlayer', tid_skin: 0, tid_cape: 0 }
        if (payload.kind === 'skin') player.tid_skin = Number(payload.tid ?? 0)
        else player.tid_cape = Number(payload.tid ?? 0)
        littleSkinWorn.set(id, player)
        emit('accounts_changed', { ...structuredClone(accounts), textureInvalidatedAccountIds: [id] })
        return success(structuredClone(player))
      }
      case 'accounts_littleskin_login_config':
        return success({ device_code: true, authorization_code: true, needs_client_id: false })
      case 'accounts_start_littleskin_login': {
        if (payload.method !== 'device_code' && payload.method !== 'authorization_code')
          return failure('Invalid login method', 'INVALID_REQUEST')
        if (littleSkinSession && !['cancelled', 'completed', 'error'].includes(littleSkinSession.status))
          return failure('Login already active', 'LITTLESKIN_LOGIN_BUSY')
        littleSkinStartedAt = Date.now()
        littleSkinSession = {
          session_id: crypto.randomUUID().replaceAll('-', ''),
          account_id: typeof payload.account_id === 'string' ? payload.account_id : null,
          method: payload.method,
          status: 'pending',
          user_code: payload.method === 'device_code' ? 'ECL-DEMO' : '',
          verification_uri:
            payload.method === 'device_code'
              ? 'https://open.littleskin.cn/oauth/link'
              : 'https://littleskin.cn/oauth/authorize',
          expires_at: Date.now() / 1000 + 300,
          profiles: [],
          error_code: '',
        }
        return success(structuredClone(littleSkinSession))
      }
      case 'accounts_poll_littleskin_login': {
        if (!littleSkinSession || payload.session_id !== littleSkinSession.session_id)
          return failure('Login session expired', 'LITTLESKIN_SESSION_EXPIRED')
        if (littleSkinSession.status === 'pending' && Date.now() - littleSkinStartedAt > 8000) {
          littleSkinSession.status = littleSkinSession.account_id ? 'ready' : 'selecting'
          littleSkinSession.profiles = [
            { id: '0123456789abcdef0123456789abcdef', name: 'LittleSkinPlayer' },
            { id: 'f123456789abcdef0123456789abcdef', name: 'LittleSkinSecondProfile' },
          ]
        }
        return success(structuredClone(littleSkinSession))
      }
      case 'accounts_select_littleskin_profile': {
        if (
          !littleSkinSession ||
          payload.session_id !== littleSkinSession.session_id ||
          littleSkinSession.status !== 'selecting' ||
          !littleSkinSession.profiles.some((profile) => profile.id === payload.profile_id)
        )
          return failure('Invalid profile', 'LITTLESKIN_INVALID_PROFILE')
        littleSkinSession.profiles = littleSkinSession.profiles.filter((profile) => profile.id === payload.profile_id)
        littleSkinSession.status = 'ready'
        return success(structuredClone(littleSkinSession))
      }
      case 'accounts_cancel_littleskin_login':
        if (!littleSkinSession || payload.session_id !== littleSkinSession.session_id)
          return failure('Login session expired', 'LITTLESKIN_SESSION_EXPIRED')
        littleSkinSession.status = 'cancelled'
        return success(structuredClone(littleSkinSession))
      case 'accounts_complete_littleskin_login': {
        if (
          !littleSkinSession ||
          payload.session_id !== littleSkinSession.session_id ||
          littleSkinSession.status !== 'ready'
        )
          return failure('Login is not ready', 'LITTLESKIN_NOT_READY')
        if (littleSkinSession.account_id) {
          const target = accounts.accounts.find((account) => account.id === littleSkinSession?.account_id)
          if (!target) return failure('Account missing', 'ACCOUNT_NOT_FOUND')
          littleSkinSession.status = 'completed'
          littleSkinAuthorized.add(target.id)
          return success(structuredClone(target))
        }
        const profile = littleSkinSession.profiles[0]!
        const account = createShowcaseAccount(profile.name, 'authlib', profile.id)
        account.auth_provider = 'littleskin'
        account.auth_server = 'https://littleskin.cn/api/yggdrasil'
        accounts.accounts.push(account)
        littleSkinSession.status = 'completed'
        setCurrentAccount(account.id)
        return success(structuredClone(account))
      }
      case 'accounts_start_microsoft_login': {
        const stages = ['authorization_confirmed', 'minecraft_token', 'profile', 'saving'] as const
        stages.forEach((stage, index) => {
          setTimeout(() => emit('accounts_microsoft_login_status', { status: 'progress', stage }), 1000 + index * 500)
        })
        setTimeout(() => emit('accounts_microsoft_login_status', { status: 'ready' }), 3200)
        return success({
          status: 'pending',
          userCode: 'ECL-DEMO',
          verificationUri: 'https://microsoft.com/link',
          message: '展示模式不会发起真实登录',
          interval: 3,
        })
      }
      case 'accounts_poll_microsoft_login':
        return success({ status: 'ready', message: '展示授权已完成' })
      case 'accounts_microsoft_login_config':
        return success({ available: true, needs_client_id: false })
      case 'accounts_cancel_microsoft_login':
        return success({ cancelled: true })
      case 'accounts_complete_microsoft_login':
        return success({
          status: 'completed',
          account: structuredClone(accounts.accounts[0]),
          message: '展示登录完成',
        })
      case 'authlib_servers':
        return success(structuredClone(showcaseAuthlibServers))
      case 'user_agreement_get':
      case 'user_agreement_save':
        return success({ accepted: true, uuid: 'showcase-agreement' })
      case 'user_agreement_clear':
        return success()
      case 'game_instances':
        return success(structuredClone(runningInstances))
      case 'game_version_stats': {
        const key = `${String(payload.game_path)}::${String(payload.version_id)}`
        return success(
          structuredClone(
            versionStats.get(key) ?? {
              launchCount: 7,
              lastRunDurationSeconds: 3862,
              totalRunDurationSeconds: 28435,
            }
          )
        )
      }
      case 'game_crash_analyze':
        return success({ ...structuredClone(showcaseCrashReport), versionId: String(payload.version_id) })
      case 'game_crash_output':
        return success({
          name: 'game-output.log',
          content:
            '[main/ERROR] Missing dependency example-lib 2.0 or newer\n[main/ERROR] Mixin apply failed example-addon.mixins.json:ClientMixin',
        })
      case 'game_crash_export':
        return success({ path: 'Showcase/EuoraCraft-crash-report.zip' })
      case 'game_launch': {
        emitLaunchProgress()
        const instance: GameInstance = {
          id: `showcase-instance-${Date.now()}`,
          name: String(payload.version_id),
          type: 'Minecraft',
          isRunning: true,
          pid: 24000 + runningInstances.length,
          version: String(payload.version_id),
          versionId: String(payload.version_id),
          loader: 'Vanilla',
          gamePath: String(payload.game_path || '.minecraft'),
        }
        runningInstances.push(instance)
        const statsKey = `${instance.gamePath}::${instance.versionId}`
        const stats = versionStats.get(statsKey) ?? {
          launchCount: 7,
          lastRunDurationSeconds: 3862,
          totalRunDurationSeconds: 28435,
        }
        versionStats.set(statsKey, { ...stats, launchCount: stats.launchCount + 1 })
        emit('game:instances_changed', {
          action: 'started',
          instanceId: instance.id,
          versionId: instance.versionId,
          gamePath: instance.gamePath,
        })
        return success({
          instanceId: instance.id,
          versionId: instance.versionId,
          gamePath: instance.gamePath,
        })
      }
      case 'game_launch_cancel':
        return success()
      case 'game_instance_stop': {
        const index = runningInstances.findIndex((instance) => instance.id === payload.instance_id)
        const [stopped] = index >= 0 ? runningInstances.splice(index, 1) : []
        if (stopped) {
          emit('game:instances_changed', {
            action: 'stopped',
            instanceId: stopped.id,
            versionId: stopped.versionId,
            gamePath: stopped.gamePath,
          })
        }
        return success()
      }
      case 'launcher_announcements_get':
        return success(structuredClone(showcaseAnnouncements))
      case 'plugin_list':
        return success(structuredClone(plugins))
      case 'plugin_info':
        return success(structuredClone(plugins.find((item) => item.name === payload.plugin_name)))
      case 'plugin_enable':
        updatePluginStatus(String(payload.plugin_name), 'enabled')
        return success()
      case 'plugin_disable':
        updatePluginStatus(String(payload.plugin_name), 'disabled')
        return success()
      case 'plugin_reload':
        updatePluginStatus(String(payload.plugin_name), 'enabled')
        return success()
      case 'plugin_unload': {
        const index = plugins.findIndex((item) => item.name === payload.plugin_name)
        if (index >= 0) plugins.splice(index, 1)
        emit('plugin:status_changed', {
          name: String(payload.plugin_name),
          action: 'unload',
          result: 'success',
        })
        return success()
      }
      case 'plugin_install':
        plugins.push({
          name: 'installed-showcase-plugin',
          title: '刚刚安装的展示插件',
          version: '1.0.0',
          description: '由展示模式在内存中创建。',
          author: 'Showcase',
          homepage: '',
          license: '',
          icon: '',
          status: payload.confirm_unverified_source ? 'pending_restart' : 'enabled',
          pending_restart: !!payload.confirm_unverified_source,
          error: null,
          dependencies: {},
          services: [],
          is_system: false,
          has_panels: false,
        } satisfies PluginInfo)
        emit('plugin:status_changed', { name: 'installed-showcase-plugin', action: 'install', result: 'success' })
        return success()
      case 'plugin_package_inspect':
        return success({
          package: {
            name: 'installed-showcase-plugin',
            version: '1.0.0',
            manifest_sha256: 'a'.repeat(64),
            file_count: 2,
            total_uncompressed_bytes: 1024,
          },
          target_tag: 'windows-x86_64-cp312',
          python_dependencies: [],
          wheel_count: 0,
          has_target_lock: false,
          unverified_source: true,
          dependencies_ready: true,
        })
      case 'plugin_directory_inspect':
        return success({
          name: 'installed-showcase-plugin',
          version: '1.0.0',
          entry_point: 'main:Plugin',
          source_path: 'Showcase/SelectedDirectory',
          target_tag: 'windows-x86_64-cp312',
          python_dependencies: [],
          wheel_count: 0,
          has_target_lock: false,
          dependencies_ready: true,
        })
      case 'plugin_get_routes':
        return success([])
      case 'plugin_get_slots':
        return success({})
      case 'plugin_instance_actions_get':
        return success({
          actions: plugins.some((plugin) => plugin.name === 'showcase-dashboard' && plugin.status === 'enabled')
            ? [{ plugin_name: 'showcase-dashboard', action_ref: instanceActionRef, label: '检查实例' }]
            : [],
        })
      case 'plugin_instance_action_run': {
        const version = showcaseScannedVersions.find(
          (item) => item.path === payload.game_path && item.versionId === payload.version_id
        )
        if (
          !version ||
          payload.plugin_name !== 'showcase-dashboard' ||
          payload.action_ref !== instanceActionRef ||
          !plugins.some((plugin) => plugin.name === payload.plugin_name && plugin.status === 'enabled')
        ) {
          return failure('实例操作已失效', 'PLUGIN_RESOURCE_NOT_FOUND')
        }
        return success({ message: `Java ${version.requiredJava ?? '未知'} · ${version.primaryLoader}` })
      }
      case 'plugin_call_command':
        return success({ command: payload.command, mode: 'showcase' })
      case 'plugin_development_get':
        return success({ enabled: false, items: [] })
      case 'plugin_open_directory':
        return success()
      case 'plugin_get_settings': {
        const name = String(payload.plugin_name)
        const state = pluginSettings.get(name) ?? {
          revision: 0,
          values: { greeting: 'Hello', notifications: true, mode: 'auto' },
        }
        pluginSettings.set(name, state)
        return success({
          installation_id: 'a'.repeat(32),
          content_digest: 'b'.repeat(64),
          schema_revision: 'c'.repeat(64),
          editable: true,
          reason: null,
          revision: state.revision,
          values: state.values,
          schema: [
            {
              key: 'greeting',
              type: 'string',
              default: 'Hello',
              label: '问候语',
              description: '展示模式下面板卡片显示的问候文字。',
            },
            {
              key: 'notifications',
              type: 'bool',
              default: true,
              label: '通知',
              description: '是否在任务完成时弹出提醒。',
            },
            {
              key: 'mode',
              type: 'select',
              default: 'auto',
              label: '刷新策略',
              description: '卡片数据的刷新方式；切换立即生效。',
              options: [
                { value: 'auto', label: '自动刷新' },
                { value: 'manual', label: '仅手动刷新' },
              ],
            },
          ],
        })
      }
      case 'plugin_update_setting': {
        const name = String(payload.plugin_name)
        const state = pluginSettings.get(name)
        if (!state || state.revision !== payload.expected_revision)
          return failure('PLUGIN_REVISION_CONFLICT', 'Settings changed')
        state.values[String(payload.key)] = payload.value
        state.revision += 1
        emit('plugin:settings_updated', { installation_id: 'a'.repeat(32) })
        return success({ revision: state.revision })
      }
      case 'search_mods': {
        const query = String(payload.query ?? '').toLowerCase()
        const type = String(payload.resource_type ?? 'mod')
        const catalog = showcaseSearchItemsByType[type] ?? showcaseMods
        const items = catalog.filter(
          (item) =>
            !query ||
            item.title.toLowerCase().includes(query) ||
            item.displayTitle.toLowerCase().includes(query) ||
            item.description.toLowerCase().includes(query)
        )
        return success({
          items: structuredClone(items),
          sources: {
            modrinth: { available: true, error: '', total: items.length },
            curseforge: { available: false, error: 'Showcase 未配置 CurseForge API Key', total: 0 },
            mcmod: { available: true, error: '', total: 1 },
          },
          total: items.length,
          query,
          ...(payload.source === 'all'
            ? {
                sessionId: 'showcase-search',
                page: 1,
                pageCount: 1,
                hasMore: false,
                totalExact: true,
                truncated: false,
              }
            : {}),
        })
      }
      case 'mod_source_config':
        return success({ curseforge: { available: false } })
      case 'get_mods':
        // 演示实例共享同一 .minecraft 目录（非隔离），Fabric/Forge 模组混装属正常情况
        return success(structuredClone(showcaseInstanceMods))
      case 'get_mod_info':
        return success({
          ...(showcaseMods.find((item) => item.id === payload.mod_id || item.projectId === payload.mod_id) ??
            showcaseMods[0]),
          body: 'Showcase 模组详情。',
          loaders: ['fabric', 'quilt'],
          gameVersions: ['1.21.5', '1.21.4'],
        })
      case 'get_mod_versions':
        return success([
          {
            id: 'showcase-mod-version',
            projectId: String(payload.mod_id ?? 'sodium'),
            name: 'Showcase 1.0.0',
            versionNumber: '1.0.0',
            gameVersions: ['1.21.5'],
            loaders: ['fabric'],
            filename: 'showcase-mod.jar',
            downloads: 1024,
            releaseType: 'release',
            dependencies: [
              {
                projectId: 'fabric-api',
                versionId: null,
                filename: null,
                dependencyType: 'required',
              },
            ],
          },
          {
            id: 'showcase-mod-version-snapshot',
            projectId: String(payload.mod_id ?? 'sodium'),
            name: 'Showcase 1.1.0-snapshot',
            versionNumber: '1.1.0-snapshot',
            gameVersions: ['26w29a'],
            loaders: ['fabric'],
            filename: 'showcase-mod-snapshot.jar',
            downloads: 512,
            releaseType: 'beta',
          },
        ])
      case 'download_mod':
        return success({
          installed: [{ filename: 'showcase-mod.jar', source: String(payload.source), skipped: false }],
          modsPath: 'Showcase/.minecraft/versions/1.21.5/mods',
        })
      case 'fs_exists':
        return success({ exists: false, is_dir: false, is_file: false })
      case 'fs_read_dir':
        return success([])
      case 'fs_read_file':
        return success({ content: '', size: 0 })
      case 'file_resolve':
        return success({ path: String(payload.path ?? '') })
      case 'select_directory':
        return success({ path: 'Showcase/SelectedDirectory' })
      case 'custom_download_defaults':
        return success({ downloadDirectory: 'Showcase/Data/downloads', userAgent: 'EuoraCraft-Launcher' })
      case 'custom_download_start':
      case 'custom_download_retry':
        return failure('展示模式无法下载文件', 'SHOWCASE_DOWNLOAD_UNAVAILABLE')
      case 'select_java':
        return success({ path: 'Showcase/Java/bin/javaw.exe' })
      case 'select_file':
        return success({
          path: payload.purpose === 'plugin-package' ? 'Showcase/Example.eclplugin' : 'Showcase/SelectedFile.zip',
        })
      case 'select_save_file':
        return success({ path: `Showcase/${String(payload.default_name || 'SavedFile')}` })
      case 'select_image':
        return success({ path: 'Showcase/SelectedImage.png', base64: '' })
      case 'select_background_video':
        return failure('展示模式暂不支持视频背景', 'BACKGROUND_VIDEO_SHOWCASE_UNSUPPORTED')
      case 'image_fetch_data_url':
        return success({})
      case 'image_save_url':
        return success({
          dataUrl: (payload as { url?: string }).url ?? '',
          base64: '',
          url: (payload as { url?: string }).url ?? '',
          path: (payload as { url?: string }).url ?? '',
        })
      case 'image_save_as':
        return success({ path: 'Showcase/SavedImage.png' })
      case 'export_logs':
        return success({ path: 'Showcase/ECL-logs.zip' })
      // 演示环境无实例分类功能：读返回空数组，写入视为空操作。
      // 该命令此前落入 default 返回 success()（data 为 undefined），
      // 导致调用方 merge 成 categories.value = undefined，渲染期 .find 崩溃
      case 'game_instance_categories_get':
        return success([])
      case 'game_instance_categories_upsert':
        return success()
      case 'game_instance_categories_delete':
        return success()

      /* ── 实例工作区：打开目录 / 存档 ── */
      case 'game_instance_folder_open':
        return success({ path: `Showcase/.minecraft/${String(payload.folder ?? 'instance')}` })
      case 'game_instance_mods_list':
        return success(structuredClone(showcaseInstanceMods))
      case 'game_instance_mod_toggle':
        return success({ enabled: true })
      case 'game_instance_mod_add':
        return success({ filename: 'showcase-mod.jar' })
      case 'game_instance_mod_remove':
        return success()
      case 'game_instance_mods_folder_open':
        return success({ path: 'Showcase/.minecraft/versions/mods' })
      case 'game_world_list':
        return success(structuredClone(worlds))
      case 'game_world_detail': {
        const world = worlds.find((item) => item.id === payload.world_id)
        return world ? success(structuredClone(world)) : failure('存档不存在', 'WORLD_NOT_FOUND')
      }
      case 'game_world_patch': {
        const world = worlds.find((item) => item.id === payload.world_id)
        if (!world) return failure('存档不存在', 'WORLD_NOT_FOUND')
        Object.assign(world, getPayload(payload.patch))
        return success(structuredClone(world))
      }
      case 'game_world_copy': {
        const source = worlds.find((item) => item.id === payload.world_id)
        if (source) {
          worlds.push({
            ...structuredClone(source),
            id: String(payload.new_world_id ?? `${source.id}-copy`),
            name: `${source.name} 副本`,
            path: `${source.path}-copy`,
          })
        }
        return success(demoOperation('world_copy'))
      }
      case 'game_world_delete': {
        const index = worlds.findIndex((item) => item.id === payload.world_id)
        if (index >= 0) worlds.splice(index, 1)
        return success()
      }
      case 'game_world_import': {
        const template = worlds[0] ?? showcaseWorlds[0]
        if (template) {
          worlds.push({
            ...structuredClone(template),
            id: `imported-${Date.now()}`,
            name: '导入的存档',
            path: String(payload.source_path ?? 'Showcase/.minecraft/saves/imported'),
          })
        }
        return success(demoOperation('world_import'))
      }
      case 'game_world_export':
        return success(demoOperation('world_export'))
      case 'game_world_icon_set': {
        const world = worlds.find((item) => item.id === payload.world_id)
        if (world) world.iconPath = String(payload.source_path ?? '')
        return success({ path: String(payload.source_path ?? '') })
      }

      /* ── 存档备份 ── */
      case 'game_world_backup_create': {
        const worldId = String(payload.world_id ?? '')
        const list = worldBackups.get(worldId) ?? []
        list.unshift({
          id: `backup-${Date.now()}`,
          createdAt: new Date().toISOString(),
          locked: false,
          automatic: false,
          size: 48_600_000,
        })
        worldBackups.set(worldId, list)
        return success(demoOperation('world_backup_create'))
      }
      case 'game_world_backup_list':
        return success(structuredClone(worldBackups.get(String(payload.world_id ?? '')) ?? []))
      case 'game_world_backup_restore':
        return success(demoOperation('world_backup_restore'))
      case 'game_world_backup_lock': {
        const list = worldBackups.get(String(payload.world_id ?? '')) ?? []
        const backup = list.find((item) => item.id === payload.backup_id)
        if (backup) backup.locked = Boolean(payload.locked)
        return success()
      }
      case 'game_world_backup_delete': {
        const worldId = String(payload.world_id ?? '')
        worldBackups.set(
          worldId,
          (worldBackups.get(worldId) ?? []).filter((item) => item.id !== payload.backup_id)
        )
        return success()
      }

      /* ── 截图 ── */
      case 'game_screenshot_list':
        return success(structuredClone(screenshots))
      case 'game_screenshot_thumbnail':
        return success({
          path:
            screenshots.find((item) => item.id === payload.screenshot_id)?.path ??
            'Showcase/.minecraft/screenshots/placeholder.png',
        })
      case 'game_screenshot_copy':
        return success()
      case 'game_screenshot_save_as':
        return success({ path: String(payload.output_path ?? 'Showcase/screenshot.png') })
      case 'game_screenshot_delete': {
        const index = screenshots.findIndex((item) => item.id === payload.screenshot_id)
        if (index >= 0) screenshots.splice(index, 1)
        return success()
      }
      case 'game_screenshot_set_cover':
      case 'game_screenshot_set_background':
        return success()

      /* ── 服务器列表 ── */
      case 'game_server_list':
        return success(structuredClone(servers))
      case 'game_server_upsert': {
        const id = payload.server_id ? String(payload.server_id) : `srv-${Date.now()}`
        const entry = {
          id,
          name: String(payload.name ?? '服务器'),
          address: String(payload.address ?? ''),
          icon: null,
          favorite: Boolean(payload.favorite),
          order: servers.length,
        }
        const index = servers.findIndex((item) => item.id === id)
        if (index >= 0) servers[index] = entry
        else servers.push(entry)
        return success(structuredClone(entry))
      }
      case 'game_server_delete': {
        const index = servers.findIndex((item) => item.id === payload.server_id)
        if (index >= 0) servers.splice(index, 1)
        return success()
      }
      case 'game_server_reorder':
        return success()
      case 'game_server_status_refresh': {
        const addresses = Array.isArray(payload.addresses) ? payload.addresses : []
        return success(
          addresses.map((address) => {
            const offline = String(address).startsWith('127.')
            return {
              address: String(address),
              online: !offline,
              latency: offline ? undefined : 24,
              playersOnline: offline ? undefined : 8_412,
              playersMax: offline ? undefined : 20_000,
            }
          })
        )
      }

      /* ── 实例资源（资源包 / 光影包 / 数据包 / 原理图） ── */
      case 'game_resource_list':
        return success(structuredClone(resources[String(payload.resource_type ?? '')] ?? []))
      case 'game_resource_toggle': {
        const list = resources[String(payload.resource_type ?? '')] ?? []
        const entry = list.find((item) => item.id === payload.resource_id)
        if (entry) entry.enabled = Boolean(payload.enabled)
        return success()
      }
      case 'game_resource_delete': {
        const type = String(payload.resource_type ?? '')
        const ids = new Set((Array.isArray(payload.resource_ids) ? payload.resource_ids : []).map(String))
        resources[type] = (resources[type] ?? []).filter((item) => !ids.has(item.id))
        return success()
      }
      case 'game_resource_install': {
        const type = String(payload.resource_type ?? '')
        const paths = Array.isArray(payload.source_paths) ? payload.source_paths : []
        const list = resources[type] ?? (resources[type] = [])
        paths.forEach((rawPath, offset) => {
          const raw = String(rawPath)
          const base = raw.split(/[\\/]/).pop() ?? 'resource'
          list.push({
            id: `${type}-${Date.now()}-${offset}`,
            type: type as never,
            path: raw,
            name: base.replace(/\.[^.]+$/, ''),
            enabled: true,
            size: 2_400_000,
            modifiedAt: new Date().toISOString(),
            sha512: null,
            source: 'local',
          })
        })
        return success(demoOperation('resource_install'))
      }
      case 'game_resource_update_check':
        return success([])
      case 'game_resource_update':
        return success(demoOperation('resource_update'))
      case 'game_resource_manifest_export':
        return success({ path: String(payload.output_path ?? 'Showcase/manifest.json') })
      case 'game_schematic_material_manifest_export':
        return success({ path: String(payload.output_path ?? 'Showcase/schematic-materials.json') })
      case 'game_resource_identify':
        return success({ matched: false })
      case 'game_schematic_preview':
        return success(structuredClone(showcaseSchematicPreview))
      case 'game_schematic_assets':
        return success({ blockstates: {}, models: {}, textures: {}, animated: [], missingBlocks: [] })

      /* ── 实例设置 / 资料与维护 ── */
      case 'game_options_read':
        return success({
          path: 'Showcase/.minecraft/options.txt',
          options: structuredClone(showcaseGameOptions),
          ignoredCount: 0,
        })
      case 'game_options_patch':
        return success({
          path: 'Showcase/.minecraft/options.txt',
          updated: Object.keys(getPayload(payload.patch)).length,
        })
      case 'game_version_settings_get':
        return success({})
      case 'game_version_settings_set':
        return success()
      case 'game_instance_profile_get':
        return success({ schemaVersion: 1 })
      case 'game_instance_profile_patch':
      case 'game_instance_profile_reset':
        return success()
      case 'game_instance_files_check':
        return success({ issues: [], downloadBytes: 0, canRepair: false })
      case 'game_instance_files_repair':
      case 'game_instance_clone':
        return success(demoOperation('instance_maintenance'))
      case 'game_instance_export_preview': {
        const operationId = crypto.randomUUID().replaceAll('-', '')
        const operation: ApplicationOperation = {
          operationId,
          kind: 'instance_export_preview',
          status: 'completed',
          percent: 100,
          result: {
            sourceRevision: 'a'.repeat(64),
            versionId: String(payload.version_id),
            isolated: true,
            dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.16.14' },
            excludedCount: 3,
            files: [
              {
                fileId: '1'.repeat(64),
                path: 'mods/fabric-api.jar',
                size: 2500000,
                category: 'mods',
                recommended: true,
              },
              { fileId: '2'.repeat(64), path: 'mods/sodium.jar', size: 1200000, category: 'mods', recommended: true },
              { fileId: '3'.repeat(64), path: 'config/options.json', size: 512, category: 'config', recommended: true },
              {
                fileId: '4'.repeat(64),
                path: 'saves/Example World/level.dat',
                size: 4096,
                category: 'saves',
                recommended: false,
              },
              {
                fileId: '5'.repeat(64),
                path: 'resourcepacks/Example.zip',
                size: 120000,
                category: 'resources',
                recommended: true,
              },
              { fileId: '6'.repeat(64), path: 'servers.dat', size: 80, category: 'servers', recommended: false },
            ],
          },
        }
        exportOperations.set(operationId, operation)
        return success(operation)
      }
      case 'game_instance_export': {
        const operationId = crypto.randomUUID().replaceAll('-', '')
        const selected = Array.isArray(payload.selected_file_ids) ? payload.selected_file_ids : []
        const referenced =
          payload.resource_mode === 'references'
            ? selected.filter((id) => ['1'.repeat(64), '2'.repeat(64)].includes(String(id))).length
            : 0
        const operation: ApplicationOperation = {
          operationId,
          kind: 'instance_export',
          status: 'completed',
          percent: 100,
          result: {
            path: String(payload.output_path),
            format: 'modrinth',
            onlineFiles: referenced,
            packedFiles: selected.length - referenced,
            selectedBytes: 3700512,
            warnings: [],
          },
        }
        exportOperations.set(operationId, operation)
        return success(operation)
      }
      case 'game_instance_delete':
      case 'game_instance_icon_set':
      case 'game_instance_pin_order_set':
      case 'game_operation_cancel':
        return success()
      case 'game_modpack_prepare':
        packSource = String(payload.source)
        return success({ operationId: packPrepareOperationId, preparationId: packPreparationId, status: 'pending' })
      case 'game_modpack_preparation_get':
        return success({
          preparationId: packPreparationId,
          status: 'ready',
          expiresAt: Date.now() / 1000 + 1800,
          cleanupPending: false,
          preview: {
            name: 'Showcase Pack',
            format: 'mrpack',
            source: packSource,
            summary: '',
            minecraftVersion: '1.21.1',
            loader: 'fabric',
            loaderVersion: '0.16.14',
            files: [
              { fileId: 'd'.repeat(32), path: 'mods/fabric-api.jar', size: 2500000, requirement: 'required' },
              { fileId: 'e'.repeat(32), path: 'mods/sodium.jar', size: 1200000, requirement: 'optional' },
              {
                fileId: 'f'.repeat(32),
                path: 'resourcepacks/Optional resource pack with a long descriptive name.zip',
                size: null,
                requirement: 'optional',
              },
              { fileId: '0'.repeat(32), path: 'mods/server-only.jar', size: 30000, requirement: 'unsupported' },
            ],
            warnings: [],
          },
        })
      case 'game_modpack_preparation_release':
        return success(true)
      case 'game_modpack_install':
        packVersionName = String(payload.new_version_id)
        packExcludedCount = Array.isArray(payload.excluded_file_ids) ? payload.excluded_file_ids.length : 0
        return success({ operationId: packInstallOperationId, status: 'pending' })
      case 'game_operation_get':
        if (exportOperations.has(String(payload.operation_id)))
          return success(exportOperations.get(String(payload.operation_id)))
        if (payload.operation_id === packPrepareOperationId)
          return success({
            operationId: packPrepareOperationId,
            kind: 'modpack_prepare',
            status: 'completed',
            percent: 100,
            result: { preparationId: packPreparationId },
          })
        if (payload.operation_id === packInstallOperationId)
          return success({
            operationId: packInstallOperationId,
            kind: packSource === 'local' ? 'instance_import' : 'modpack_online_install',
            status: 'completed',
            percent: 100,
            result: {
              versionId: packVersionName,
              format: 'mrpack',
              downloadedFiles: 3 - packExcludedCount,
              excludedOptionalFiles: packExcludedCount,
              unsupportedFiles: 1,
              overridesFiles: 2,
              baseVersion: 'fabric-0.16.14-1.21.1',
              warnings: [],
            },
          })
        return success(demoOperation('showcase'))
      case 'game_crash_list':
        return success([])
      case 'game_fabric_api_versions':
        return success([])
      case 'game_config_get':
        return success({})
      case 'game_config_patch':
      case 'game_config_set':
        return success()

      /* ── 启动器信息 / 更新 / 进程 ── */
      case 'launcher_info':
        return success({
          version: '1.4.2-alpha.3+20260906',
          version_type: 'alpha',
          debug: true,
          active_window_chrome: 'custom',
          system_shadow_supported: false,
          system: {
            os_name: 'Windows 11',
            os_version: '10.0.26100',
            architecture: 'AMD64',
            python_version: '3.13.14',
            memory_total_mb: 32768,
          },
        })
      case 'launcher_check_update':
        return success({
          status: 'up_to_date',
          current_version: '1.4.2-alpha.3+20260906',
          channel: 'alpha',
          latest_version: null,
          latest_url: null,
          latest_notes: null,
        })
      case 'launcher_update_status':
        return success({ enabled: true })
      case 'launcher_update_download':
      case 'launcher_update_apply':
      case 'launcher_errors_ack':
        return success()
      case 'launcher_errors_pending':
        return success([])
      case 'process_instances':
        return success({ instances: [] })
      case 'process_stop':
      case 'process_input':
      case 'debug_devtools_open':
      case 'debug_process_spawn':
        return success()
      case 'logs_get_history':
        return success({ logs: [] })

      /* ── 文件 / 账户辅助 ── */
      case 'select_files':
        return success({
          paths: ['Showcase/Downloads/demo-resource.zip'],
        })
      case 'image_url_resolve': {
        // 展示模式无真实协议服务：签发地址直接复用内联 SVG 占位图
        const placeholder =
          'data:image/svg+xml;utf8,' +
          encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#1f232b"/><text x="50%" y="50%" fill="#5c5c5c" font-family="sans-serif" font-size="14" text-anchor="middle" dominant-baseline="middle">Showcase 图片</text></svg>'
          )
        return success({ url: placeholder, cached: false, stale: false })
      }
      case 'image_read_file':
        // 占位图：展示模式下所有本地图片读取均返回同一张内联 SVG
        return success({
          dataUrl:
            'data:image/svg+xml;utf8,' +
            encodeURIComponent(
              '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#1f232b"/><text x="50%" y="50%" fill="#5c5c5c" font-family="sans-serif" font-size="14" text-anchor="middle" dominant-baseline="middle">Showcase 图片</text></svg>'
            ),
        })
      case 'image_list_files':
        return success({ files: [] })
      case 'background_video_open':
        return failure('展示模式暂不支持视频背景', 'BACKGROUND_VIDEO_SHOWCASE_UNSUPPORTED')
      case 'accounts_auth_providers':
        return success([])
      case 'accounts_default_skins':
        return success([])
      case 'accounts_authlib_login_config':
        return success({ available: false })
      case 'accounts_add_plugin':
        return success()
      case 'accounts_set_favorite':
      case 'accounts_set_pinned':
        emit('accounts_changed', { ...structuredClone(accounts), textureInvalidatedAccountIds: [] })
        return success(structuredClone(accounts))
      case 'accounts_set_offline_skin':
        emit('accounts_changed', {
          ...structuredClone(accounts),
          textureInvalidatedAccountIds: [String(payload.account_id)],
        })
        return success(structuredClone(accounts))
      case 'open_url':
      case 'open_folder':
      case 'open_mods_folder':
      case 'open_resourcepacks_folder':
      case 'open_saves_folder':
      case 'open_shaderpacks_folder':
        return success()
      case 'download_mod_to_path':
        return success({ filename: 'showcase-mod.jar' })
      case 'detect_modpack_type':
        return success({ type: 'unknown' })
      case 'import_modpack':
      case 'export_modpack':
        return success()
      default:
        return success()
    }
  }

  return {
    mode: 'showcase',
    available: true,
    invoke,
    async listen<T>(event: string, handler: (payload: T) => void) {
      const handlers = listeners.get(event) ?? new Set<EventHandler>()
      const trackedHandler = handler as EventHandler
      handlers.add(trackedHandler)
      listeners.set(event, handlers)
      return () => {
        handlers.delete(trackedHandler)
        if (handlers.size === 0) listeners.delete(event)
      }
    },
    convertFileSrc() {
      return null
    },
  }
}
