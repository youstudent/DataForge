import { ref } from 'vue'

export type ConfirmTone = 'default' | 'danger'

export interface ConfirmOptions {
  title: string
  description?: string
  detail?: string
  confirmLabel?: string
  cancelLabel?: string
  tone?: ConfirmTone
}

export interface ConfirmState extends Required<ConfirmOptions> {
  open: boolean
  resolve: ((value: boolean) => void) | null
}

const state = ref<ConfirmState>({
  open: false,
  title: '',
  description: '',
  detail: '',
  confirmLabel: '确认执行',
  cancelLabel: '取消',
  tone: 'danger',
  resolve: null,
})

/** 全局确认弹框，返回用户是否确认；新的调用会取消上一个未完成的弹框 */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  state.value.resolve?.(false)
  return new Promise<boolean>(resolve => {
    state.value = {
      open: true,
      title: options.title,
      description: options.description ?? '',
      detail: options.detail ?? '',
      confirmLabel: options.confirmLabel ?? '确认执行',
      cancelLabel: options.cancelLabel ?? '取消',
      tone: options.tone ?? 'danger',
      resolve,
    }
  })
}

export function resolveConfirm(value: boolean) {
  const resolve = state.value.resolve
  state.value = { ...state.value, open: false, resolve: null }
  resolve?.(value)
}

export function useConfirmState() {
  return state
}