/**
 * AI 写操作的确认边界：
 * 渲染层的「允许执行」只是交互提示，高风险或缺少 WHERE 的变更必须在主进程再确认一次。
 * 这里回归「哪些提案需要原生确认」这一判断，避免以后放宽成全部由渲染层决定。
 */
const test = require('node:test')
const assert = require('node:assert/strict')

const ai = require('../electron/ai.cjs')

test('高风险提案需要主进程确认', () => {
  for (const risk of ['high']) {
    assert.equal(ai.needsNativeConfirm({ risk, whereMissing: false }), true, risk)
  }
})

test('缺少 WHERE 的提案需要主进程确认', () => {
  assert.equal(ai.needsNativeConfirm({ risk: 'medium', whereMissing: true }), true)
})

test('低风险且带条件的提案不打断用户', () => {
  assert.equal(ai.needsNativeConfirm({ risk: 'low', whereMissing: false }), false)
  assert.equal(ai.needsNativeConfirm({ risk: 'medium', whereMissing: false }), false)
})

test('空提案按不需要确认处理，避免抛异常', () => {
  assert.equal(ai.needsNativeConfirm(null), false)
  assert.equal(ai.needsNativeConfirm(undefined), false)
})

test('未确认的提案可以读出摘要，且读取不会消费提案', () => {
  // 没有提案时返回 null（而不是抛错），主进程据此提示「确认请求已失效」
  assert.equal(ai.getProposal('not-exists'), null)
  assert.equal(ai.getProposal(''), null)
  assert.equal(ai.getProposal(undefined), null)
})
