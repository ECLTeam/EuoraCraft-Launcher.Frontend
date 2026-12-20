<template>
  <section v-if="actions.length || loadFailed" class="actions-card" :aria-label="t('versions.detail.pluginActions')">
    <div class="actions-card__header">{{ t('versions.detail.pluginActions') }}</div>
    <div class="instance-plugin-actions">
      <div v-for="action in actions" :key="action.action_ref">
        <div class="instance-plugin-actions__control">
          <UiButton variant="secondary" size="sm" :loading="isPending(action)" @click="run(action)">
            {{ action.label }}
          </UiButton>
          <span class="instance-plugin-actions__source">{{ action.plugin_name }}</span>
        </div>
        <div role="status">
          <p v-if="results[action.action_ref]" class="instance-plugin-actions__result">
            {{ results[action.action_ref] }}
          </p>
        </div>
        <p v-if="failedActions.has(action.action_ref)" role="alert" class="instance-plugin-actions__error">
          {{ t('versions.detail.pluginActionFailed') }}
        </p>
      </div>
      <div v-if="loadFailed" class="instance-plugin-actions__control">
        <span role="alert">{{ t('versions.detail.pluginActionsLoadFailed') }}</span>
        <UiButton size="sm" variant="secondary" @click="refresh">{{
          t('versions.detail.pluginActionsRetry')
        }}</UiButton>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { UiButton } from '@/components/ui'
import { pluginInstanceActionsApi } from '@/features/plugins/api/pluginInstanceActionsApi'
import type { ScannedVersion } from '@/types/instances'
import type { PluginInstanceAction } from '@/types/plugins'

const props = defineProps<{ version: Pick<ScannedVersion, 'path' | 'versionId'> | null }>()
const { t } = useI18n()
const actions = shallowRef<PluginInstanceAction[]>([])
const results = ref<Record<string, string>>({})
const failedActions = ref(new Set<string>())
const pending = ref(new Set<string>())
const loadFailed = ref(false)
let selection = 0
let listRequest = 0

async function refresh() {
  if (!props.version) return
  const request = ++listRequest
  try {
    const registered = await pluginInstanceActionsApi.list()
    if (request !== listRequest) return
    const previous = new Map(actions.value.map((action) => [action.action_ref, action]))
    actions.value = registered.map((action) => previous.get(action.action_ref) ?? action)
    loadFailed.value = false
  } catch {
    if (request === listRequest) loadFailed.value = true
  }
}

function pendingKey(action: PluginInstanceAction, version: Pick<ScannedVersion, 'path' | 'versionId'>) {
  return JSON.stringify([action.action_ref, version.path, version.versionId])
}

function isPending(action: PluginInstanceAction) {
  return props.version !== null && pending.value.has(pendingKey(action, props.version))
}

async function run(action: PluginInstanceAction) {
  const version = props.version
  if (!version || !actions.value.includes(action)) return
  const currentSelection = selection
  const key = pendingKey(action, version)
  if (pending.value.has(key)) return
  pending.value.add(key)
  delete results.value[action.action_ref]
  failedActions.value.delete(action.action_ref)
  const canShowResult = () => selection === currentSelection && actions.value.includes(action)
  try {
    const message = await pluginInstanceActionsApi.run(action, version.path, version.versionId)
    if (canShowResult()) results.value[action.action_ref] = message
  } catch {
    if (canShowResult()) failedActions.value.add(action.action_ref)
  } finally {
    pending.value.delete(key)
  }
}

const stopListening = pluginInstanceActionsApi.onStatusChanged((plugin) => {
  actions.value = actions.value.filter((action) => {
    if (plugin && action.plugin_name !== plugin) return true
    delete results.value[action.action_ref]
    failedActions.value.delete(action.action_ref)
    return false
  })
  void refresh()
})

watch(
  [() => props.version?.path, () => props.version?.versionId],
  () => {
    selection += 1
    listRequest += 1
    results.value = {}
    failedActions.value.clear()
    loadFailed.value = false
    if (props.version) void refresh()
    else actions.value = []
  },
  { immediate: true, flush: 'sync' }
)

onScopeDispose(() => {
  selection += 1
  listRequest += 1
  stopListening()
})
</script>

<style scoped src="@/styles/views/instances/InstanceDetailModal.css"></style>
<style scoped>
.instance-plugin-actions {
  display: grid;
  gap: var(--s-md);
  padding: var(--s-md) var(--s-lg);
}

.instance-plugin-actions__control {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-sm);
}

.instance-plugin-actions__source {
  color: var(--ecl-text-secondary);
  overflow-wrap: anywhere;
}

.instance-plugin-actions__result,
.instance-plugin-actions__error {
  margin: var(--s-sm) 0 0;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.instance-plugin-actions__error {
  color: var(--error);
}
</style>
