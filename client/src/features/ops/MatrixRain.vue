<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

/** 经典 Matrix 雨字符集：片假名 + 数字 + 符号 */
const GLYPHS = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ$+-*/=%"\'#&_(),.;:?!\\|{}<>[]^~'
const FONT_SIZE = 16
const FPS = 24
const FADE = 0.12

const canvas = ref<HTMLCanvasElement>()

let ctx: CanvasRenderingContext2D | null = null
let raf = 0
let observer: ResizeObserver | null = null
let drops: { row: number; speed: number }[] = []
let width = 0
let height = 0
let lastFrame = 0
let running = false

function randomGlyph() {
  return GLYPHS[(Math.random() * GLYPHS.length) | 0]
}

function resetDrop(drop: { row: number; speed: number }) {
  drop.row = -Math.random() * 24
  drop.speed = 0.35 + Math.random() * 0.95
}

function draw(now: number) {
  if (!ctx) return
  if (!running) {
    raf = 0
    return
  }
  raf = requestAnimationFrame(draw)
  if (now - lastFrame < 1000 / FPS) return
  lastFrame = now

  // 拖尾：每帧用低透明度底色覆盖，历史字符逐帧变暗
  ctx.fillStyle = `rgba(5, 10, 6, ${FADE})`
  ctx.fillRect(0, 0, width, height)
  ctx.font = `${FONT_SIZE}px monospace`
  ctx.textBaseline = 'top'

  for (let index = 0; index < drops.length; index += 1) {
    const drop = drops[index]
    const x = index * FONT_SIZE
    const y = Math.floor(drop.row) * FONT_SIZE

    if (y >= -FONT_SIZE && y < height) {
      const glyph = randomGlyph()
      // 少量头部字符高亮闪光，其余为暗绿，避免抢终端文字的对比度
      if (Math.random() < 0.07) {
        ctx.fillStyle = '#bdf2d2'
        ctx.shadowColor = 'rgba(125, 255, 160, 0.55)'
        ctx.shadowBlur = 4
      } else {
        ctx.fillStyle = '#2a9c55'
        ctx.shadowColor = 'rgba(51, 255, 102, 0.35)'
        ctx.shadowBlur = 2
      }
      ctx.fillText(glyph, x, y)
      ctx.shadowBlur = 0
    }

    drop.row += drop.speed
    if (drop.row * FONT_SIZE > height + FONT_SIZE * 6 && Math.random() < 0.06) {
      resetDrop(drop)
    }
  }
}

function start() {
  if (running && !raf) {
    lastFrame = 0
    raf = requestAnimationFrame(draw)
  }
}

function stop() {
  if (raf) {
    cancelAnimationFrame(raf)
    raf = 0
  }
}

function resize() {
  const element = canvas.value
  const parent = element?.parentElement
  if (!element || !parent) return
  const rect = parent.getBoundingClientRect()
  width = Math.max(1, Math.floor(rect.width))
  height = Math.max(1, Math.floor(rect.height))
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  element.width = Math.floor(width * dpr)
  element.height = Math.floor(height * dpr)
  element.style.width = `${width}px`
  element.style.height = `${height}px`

  ctx = element.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#050a06'
  ctx.fillRect(0, 0, width, height)

  const columns = Math.ceil(width / FONT_SIZE)
  drops = Array.from({ length: columns }, () => {
    const drop = { row: 0, speed: 1 }
    drop.row = Math.random() * (-height / FONT_SIZE)
    resetDrop(drop)
    return drop
  })

  running = width > 4 && height > 4 && !document.hidden
  if (running) start()
  else stop()
}

function onVisibility() {
  if (document.hidden) {
    stop()
  } else if (running) {
    start()
  }
}

onMounted(() => {
  resize()
  observer = new ResizeObserver(() => resize())
  if (canvas.value?.parentElement) observer.observe(canvas.value.parentElement)
  document.addEventListener('visibilitychange', onVisibility)
})

onBeforeUnmount(() => {
  stop()
  observer?.disconnect()
  observer = null
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<template>
  <canvas ref="canvas" class="ops-matrix" aria-hidden="true" />
</template>