import type { Component } from 'vue'

export interface MenuItem {
  label: string
  hint?: string
  disabled?: boolean
  danger?: boolean
  action?: () => void
}

export interface CommandItem {
  id: string
  label: string
  hint?: string
  group: string
  action: () => void
}

export interface ContextItem {
  key: string
  label: string
  icon?: Component
  tone?: 'default' | 'danger' | 'warning'
  disabled?: boolean
  divider?: boolean
  action?: () => void
}
