import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import InstancePluginActions from './InstancePluginActions.vue'

const api = vi.hoisted(() => ({
  list: vi.fn(),
  run: vi.fn(),
  onStatusChanged: vi.fn(),
}))

vi.mock('@/features/plugins/api/pluginInstanceActionsApi', () => ({ pluginInstanceActionsApi: api }))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))

const action = { plugin_name: 'inspector', action_ref: 'first-run', label: 'Check instance' }
const first = { path: 'first-root', versionId: 'shared-version' }
const second = { path: 'second-root', versionId: 'shared-version' }

function deferredMessage() {
  let resolve!: (message: string) => void
  const promise = new Promise<string>((resolveMessage) => {
    resolve = resolveMessage
  })
  return { promise, resolve }
}

describe('InstancePluginActions', () => {
  const disconnect = vi.fn()
  let changeStatus: (name: string) => void

  beforeEach(() => {
    vi.resetAllMocks()
    api.list.mockResolvedValue([action])
    api.onStatusChanged.mockImplementation((handler: typeof changeStatus) => {
      changeStatus = handler
      return disconnect
    })
  })

  it('runs the selected instance once and displays the response as text', async () => {
    const response = deferredMessage()
    api.run.mockReturnValue(response.promise)
    const wrapper = mount(InstancePluginActions, { props: { version: first } })
    await flushPromises()
    const button = wrapper.get('button')
    await button.trigger('click')
    await button.trigger('click')
    expect(button.attributes('disabled')).toBeDefined()
    expect(api.run).toHaveBeenCalledExactlyOnceWith(action, first.path, first.versionId)
    response.resolve('<b>Java 21</b>')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toBe('<b>Java 21</b>')
    expect(wrapper.find('b').exists()).toBe(false)
    wrapper.unmount()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('discards a response from another root with the same version ID', async () => {
    const response = deferredMessage()
    api.run.mockReturnValueOnce(response.promise).mockResolvedValueOnce('Second instance')
    const wrapper = mount(InstancePluginActions, { props: { version: first } })
    await flushPromises()
    await wrapper.get('button').trigger('click')
    await wrapper.setProps({ version: second })
    await flushPromises()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    response.resolve('First instance')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toBe('Second instance')
    expect(api.run).toHaveBeenLastCalledWith(action, second.path, second.versionId)
    wrapper.unmount()
  })

  it('removes disabled buttons while a request is pending and ignores the old reply after re-enable', async () => {
    const response = deferredMessage()
    api.run.mockReturnValue(response.promise)
    const wrapper = mount(InstancePluginActions, { props: { version: first } })
    await flushPromises()
    await wrapper.get('button').trigger('click')
    api.list.mockResolvedValueOnce([])
    changeStatus(action.plugin_name)
    await flushPromises()
    expect(wrapper.find('button').exists()).toBe(false)
    api.list.mockResolvedValueOnce([{ ...action, action_ref: 'next-run' }])
    changeStatus(action.plugin_name)
    await flushPromises()
    response.resolve('Old Worker response')
    await flushPromises()
    expect(wrapper.get('button').text()).toBe(action.label)
    expect(wrapper.get('[role="status"]').text()).toBe('')
    wrapper.unmount()
  })
})
