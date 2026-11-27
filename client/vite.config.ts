import { fileURLToPath, URL } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { defineConfig, type Plugin } from 'vite'

/**
 * 生产包的 CSP 不带开发专用的回环地址（Vite HMR 的 ws/http）：
 * 开发环境需要它们，打包后的应用没有任何本地回环请求。
 * ctx.bundle 只在构建时存在，用它区分两种场景。
 */
function stripDevCsp(): Plugin {
  return {
    name: 'dataforge-prod-csp',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (!ctx.bundle) return html
        return html
          .replace(' ws://127.0.0.1:5173', '')
          .replace(' http://127.0.0.1:5173', '')
      },
    },
  }
}

export default defineConfig({
  base: './',
  plugins: [vue(), tailwindcss(), stripDevCsp()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: { strictPort: true },
  build: {
    rollupOptions: {
      output: {
        /** 第三方库按用途拆包：编辑器与终端体积大且更新频率低，独立成块便于缓存 */
        manualChunks(id) {
          if (!id.includes('node_modules')) return
          if (id.includes('@codemirror') || id.includes('codemirror') || id.includes('@lezer')) return 'editor'
          if (id.includes('@xterm')) return 'terminal'
          if (id.includes('lucide-vue-next')) return 'icons'
          if (id.includes('@vue') || id.includes('/vue/') || id.includes('pinia')) return 'vue'
          return 'vendor'
        },
      },
    },
  },
})
