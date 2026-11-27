/**
 * AI 域 IPC：对话、取消、密钥与模型配置；写操作执行前由主进程再次确认。
 */
const ai = require('../ai.cjs')

module.exports = function registerAiIpc(ctx) {
  const { handle, confirmHighRisk } = ctx

  handle('ai:chat', (event, payload) => ai.chat(payload, event.sender))
  handle('ai:cancel', (_event, requestId) => ai.cancel(requestId))
  /**
   * AI 写操作：高风险或缺少 WHERE 的变更在执行前由主进程再确认一次。
   * 渲染层的确认卡片只是交互提示，被注入的页面可以静默调用这个通道，
   * 所以「用户同意过」必须由主进程自己取证。
   */
  handle('ai:write-approve', async (event, proposalId) => {
    const proposal = ai.getProposal(proposalId)
    if (!proposal) return { ok: false, error: '确认请求已失效，请让 AI 重新生成' }
    if (ai.needsNativeConfirm(proposal)) {
      const target = proposal.target || {}
      const lines = [
        `目标：${[target.connectionName, target.host, target.database].filter(Boolean).join(' · ') || '当前连接'}`,
        proposal.risk === 'high' ? '风险：高（会改动结构或大量数据）' : '风险：中（缺少 WHERE 条件，会影响整张表）',
      ]
      if (proposal.purpose) lines.push(`目的：${proposal.purpose}`)
      lines.push('', proposal.sql.length > 1200 ? proposal.sql.slice(0, 1200) + '\n…（SQL 已截断）' : proposal.sql)
      const ok = await confirmHighRisk(event, {
        title: '执行 AI 建议的变更',
        message: proposal.whereMissing
          ? '该语句没有 WHERE 条件，会修改整张表'
          : 'AI 提交的高风险变更即将执行',
        detail: lines.join('\n'),
        confirmLabel: '执行变更',
      })
      if (!ok) {
        // 用户在主进程确认窗口取消：直接作废提案，避免被重复尝试
        ai.rejectWrite(proposalId)
        return { ok: true, canceled: true }
      }
    }
    return ai.approveWrite(proposalId)
  })
  handle('ai:write-reject', (_event, proposalId) => ai.rejectWrite(proposalId))
  handle('ai:key-has', () => ai.hasKey())
  handle('ai:key-set', (_event, key) => ai.setKey(key))
  handle('ai:key-clear', () => ai.clearKey())
  handle('ai:test', () => ai.test())
  handle('ai:config-get', () => ai.getConfig())
  handle('ai:config-save', (_event, payload) => ai.saveConfig(payload))
}
