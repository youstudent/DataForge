import { ref } from 'vue'

export type ToastTone = 'default' | 'success' | 'warning' | 'error'

export interface ToastItem { id: number; text: string; tone: ToastTone }

const items = ref<ToastItem[]>([])
let sequence = 0

function push(text: string, tone: ToastTone = 'default') {
  const id = ++sequence
  items.value = [...items.value.slice(-2), { id, text, tone }]
  window.setTimeout(() => {
    items.value = items.value.filter(item => item.id !== id)
  }, 2600)
}

export function useToast() {
  return { items, push }
}
