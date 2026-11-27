<script setup lang="ts">
import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { MySQL, sql as sqlLanguage } from '@codemirror/lang-sql'
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView, drawSelection, dropCursor, keymap, lineNumbers } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { settingsState } from '@/features/settings/useSettings'
import { createSchemaCompletion, type CompletionTable } from './completion'
import { createRedisCompletion } from './redisCompletion'
import { redisLanguage } from './redisLanguage'
import { statementAtOffset } from './sql'

const props = defineProps<{
  /** 当前连接已加载的表与视图（函数形式，保证取到最新数据） */
  tables?: () => CompletionTable[]
  /** 当前默认库 */
  database?: () => string
  /** 按需读取表字段名 */
  loadColumns?: (database: string, table: string) => Promise<string[]>
  /** redis：按行执行，不做 SQL 语句切分 */
  mode?: 'sql' | 'redis'
  /** Redis 参数位置补全用的键名（当前连接已加载的键） */
  redisKeys?: () => string[]
}>()

const model = defineModel<string>({ required: true })
const emit = defineEmits<{ run: [selection: string] }>()
const container = ref<HTMLElement>()
let view: EditorView | undefined

const highlight = HighlightStyle.define([
  { tag: tags.keyword, class: 'tok-keyword' },
  { tag: [tags.string, tags.special(tags.string)], class: 'tok-string' },
  { tag: [tags.number, tags.bool, tags.null], class: 'tok-number' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], class: 'tok-comment' },
  { tag: tags.invalid, class: 'tok-danger' },
])

const autocompleteCompartment = new Compartment()
const languageCompartment = new Compartment()

const sqlSupport = sqlLanguage({ dialect: MySQL })

const redisSource = createRedisCompletion({ getKeys: () => props.redisKeys?.() ?? [] })

function languageFor(mode?: 'sql' | 'redis') {
  return mode === 'redis' ? redisLanguage : sqlSupport
}

function autocompleteFor(mode?: 'sql' | 'redis', enabled = settingsState.autocomplete) {
  if (!enabled) return []
  return mode === 'redis' ? autocompletion({ override: [redisSource] }) : autocompletion()
}

const schemaCompletion = createSchemaCompletion({
  getTables: () => props.tables?.() ?? [],
  getDatabase: () => props.database?.() ?? '',
  loadColumns: (database, table) => props.loadColumns?.(database, table) ?? Promise.resolve([]),
})

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--editor-bg, #ffffff)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', fontSize: 'var(--code-size, 12.5px)', lineHeight: '22px' },
  '.cm-content': { padding: '0 12px 0 0', caretColor: 'var(--accent)', color: 'var(--text-strong)' },
  '.cm-line': { padding: '0' },
  '.cm-gutters': {
    minWidth: '46px',
    backgroundColor: 'var(--editor-bg, #ffffff)',
    border: 'none',
    color: 'var(--text-ghost)',
    fontSize: '11px',
    lineHeight: '22px',
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 14px 0 0', minWidth: '46px' },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text-faint)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, ::selection': { backgroundColor: 'var(--accent-soft) !important' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--accent-soft)', outline: 'none' },
})

function run(mode: 'auto' | 'script' = 'auto') {
  if (!view) return
  const source = view.state.doc.toString()
  const selection = view.state.selection.main
  if (mode !== 'script' && !selection.empty) {
    const selected = view.state.sliceDoc(selection.from, selection.to)
    if (selected.trim()) {
      emit('run', selected)
      return
    }
  }
  if (mode === 'script' || props.mode === 'redis') {
    emit('run', source)
    return
  }
  const statement = statementAtOffset(source, selection.head)
  emit('run', statement?.sql ?? source)
}

defineExpose({
  run,
  focus: () => view?.focus(),
  /** 当前选区文本，未选中时返回空字符串 */
  selection: () => {
    if (!view) return ''
    const range = view.state.selection.main
    return range.empty ? '' : view.state.sliceDoc(range.from, range.to)
  },
})

watch(model, value => {
  if (!view) return
  if (value === view.state.doc.toString()) return
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
})

watch(() => settingsState.autocomplete, enabled => {
  view?.dispatch({ effects: autocompleteCompartment.reconfigure(autocompleteFor(props.mode, enabled)) })
})

watch(() => props.mode, mode => {
  view?.dispatch({
    effects: [
      languageCompartment.reconfigure(languageFor(mode)),
      autocompleteCompartment.reconfigure(autocompleteFor(mode)),
    ],
  })
})

onMounted(() => {
  view = new EditorView({
    doc: model.value,
    parent: container.value,
    extensions: [
      lineNumbers(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
      autocompleteCompartment.of(autocompleteFor(props.mode)),
      languageCompartment.of(languageFor(props.mode)),
      sqlSupport.language.data.of({ autocomplete: schemaCompletion }),
      syntaxHighlighting(highlight),
      theme,
      EditorView.contentAttributes.of({ 'aria-label': 'SQL 编辑器' }),
      EditorView.updateListener.of(update => {
        if (update.docChanged) model.value = update.state.doc.toString()
      }),
      EditorView.domEventHandlers({
        // 点击文末下方空白（如空文档或内容不足一屏）时，原生逻辑无法定位光标，
        // 这里接管：聚焦编辑器并把光标放到末尾
        mousedown(event, view) {
          if (event.button !== 0) return false
          if (view.posAtCoords({ x: event.clientX, y: event.clientY }) != null) return false
          event.preventDefault()
          view.dispatch({ selection: { anchor: view.state.doc.length } })
          view.focus()
          return true
        },
        keydown(event) {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault()
            run(event.shiftKey ? 'script' : 'auto')
            return true
          }
          return false
        },
      }),
    ],
  })
})

onBeforeUnmount(() => view?.destroy())
</script>

<template>
  <div ref="container" class="sql-editor" />
</template>
