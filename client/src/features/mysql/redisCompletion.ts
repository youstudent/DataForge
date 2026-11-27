import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { REDIS_COMMANDS } from './redisLanguage'

/**
 * Redis 补全：行首补命令（带参数提示），参数位置优先补当前连接已加载的键名。
 */
export function createRedisCompletion(options: { getKeys?: () => string[] } = {}) {
  return (context: CompletionContext): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos)
    const before = line.text.slice(0, context.pos - line.from)
    const word = context.matchBefore(/[\w:./@*-]*/)
    if (!word && !context.explicit) return null

    const firstToken = !/\s/.test(before.trimStart())
    if (firstToken) {
      return {
        from: word?.from ?? context.pos,
        options: REDIS_COMMANDS.map(command => ({
          label: command.name,
          detail: command.hint,
          type: 'keyword',
        })),
        validFor: /^[\w]*$/,
      }
    }

    const keys = (options.getKeys?.() ?? []).slice(0, 500)
    if (!keys.length) return null
    return {
      from: word?.from ?? context.pos,
      options: keys.map(label => ({ label, type: 'variable' })),
      validFor: /^[\w:./@*-]*$/,
    }
  }
}
