import pluginVue from 'eslint-plugin-vue'
import { defineConfigWithVueTs, vueTsConfigs } from '@vue/eslint-config-typescript'
import skipFormatting from '@vue/eslint-config-prettier/skip-formatting'

export default defineConfigWithVueTs(
  {
    name: 'app/files-to-lint',
    files: ['**/*.{ts,mts,tsx,vue}'],
  },
  {
    name: 'app/files-to-ignore',
    ignores: ['dist/**', 'release/**', 'fuse-check/**', 'node_modules/**', 'electron/**', 'test/**', 'scripts/**'],
  },
  {
    name: 'app/rules',
    rules: {
      // 基础 UI 组件沿用简洁命名（Button、ToastStack 内部引用）
      'vue/multi-word-component-names': ['error', { ignores: ['Button'] }],
    },
  },
  pluginVue.configs['flat/essential'],
  vueTsConfigs.recommended,
  skipFormatting,
)
