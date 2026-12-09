/**
 * Windows 通知回归测试（无框架，`node tests/windows-notify.mjs`）。
 *
 * 需求：需要人工授权时弹 Windows 级通知（Toast 优先、托盘气泡兜底）。
 * 断言：
 *   ① buildNotifyText：多行压成单行、超长截断、默认/自定义标题
 *   ② 转人工路径触发通知（通道用 .mjs 替身，不真弹窗），内容含工具名与理由
 *   ③ 同一条通知 10 秒内去重（连续两次相同请求只通知一次）
 *   ④ 自动放行路径不通知
 *   ⑤ notify.enabled=false 时完全不通知
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'approval-gate-notify-'))
process.env.DSH_HOME = home
const dataDir = join(home, 'auto-approve')
mkdirSync(dataDir, { recursive: true })
const allowlistPath = join(dataDir, 'allowlist.json')
const notifyLog = join(home, 'notify.log')

// 通知通道替身：真实实现会 spawn powershell.exe，这里换成写文件，避免测试弹窗
const stub = join(home, 'notify-stub.mjs')
writeFileSync(stub, [
  "import { appendFileSync } from 'node:fs'",
  'appendFileSync(process.env.DSH_NOTIFY_LOG, JSON.stringify({',
  '  title: process.env.DSH_NOTIFY_TITLE,',
  '  text: process.env.DSH_NOTIFY_TEXT,',
  '  tool: process.env.DSH_NOTIFY_TOOL',
  "}) + '\\n')"
].join('\n'), 'utf8')
process.env.DSH_APPROVAL_GATE_NOTIFY_CMD = stub
process.env.DSH_NOTIFY_LOG = notifyLog

function writeConfig(extra = {}) {
  writeFileSync(allowlistPath, JSON.stringify({
    version: 3,
    denyKeywords: [],
    allowRules: [],
    denyRules: [],
    hardCategories: ['deletion', 'credential', 'remote', 'system', 'bulk'],
    riskyThreshold: 3,
    judgeTimeoutMs: 20000,
    learning: { enabled: false },
    ...extra
  }, null, 2), 'utf8')
}
writeConfig()

const plugin = (await import('../src/index.mjs')).default
const { buildNotifyText } = await import('../src/index.mjs')

function makeHost(reply) {
  const calls = []
  let approvalHandler = null
  const session = {
    id: 'session-notify',
    header: { id: 'session-notify', cwd: 'D:\\deepSeekHarnessWorkspace' },
    snapshotEvents: () => []
  }
  const ctx = {
    llm: { stream(options) { calls.push(options); return (async function* () { for (const c of reply()) yield c })() } },
    permissionPresets: { current: () => 'auto-approve' },
    get: (name) => name === 'agentDefaultModel'
      ? { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }) }
      : undefined,
    timeout: (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref() }),
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    on: (event, h) => { if (event === 'approval/request') approvalHandler = h; return () => {} },
    logger: { info() {}, warn() {}, error() {} }
  }
  plugin.apply(ctx)
  if (!approvalHandler) throw new Error('插件未注册 approval/request 处理器')
  return {
    calls,
    request: (justification) => approvalHandler({
      agent: { session },
      toolName: 'edit',
      reason: `escalate sandbox to danger-full-access: ${justification}`,
      callId: 'call-notify'
    }, async () => 'allowed-once')
  }
}

const text = (t) => [{ type: 'text-delta', text: t }, { type: 'finish', reason: { kind: 'stop' } }]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readLog = () => existsSync(notifyLog)
  ? readFileSync(notifyLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []

let failed = 0
const check = (name, cond, detail) => {
  if (cond) { console.log(`  ✓ ${name}`) } else { failed++; console.error(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ---- ① 文本组装 ----
console.log('① buildNotifyText：单行/截断/标题')
{
  const long = '第一行\n第二行   ' + 'x'.repeat(200)
  const built = buildNotifyText('edit', long)
  check('默认标题', built.title === 'DSH 需要你授权')
  check('压成单行', !built.text.includes('\n'))
  check('超长截断带省略号', built.text.endsWith('…') && built.text.length <= 152, `len=${built.text.length}`)
  check('带工具名前缀', built.text.startsWith('[edit] '))
  check('自定义标题生效', buildNotifyText('pwsh', 'x', '自定义').title === '自定义')
  check('空理由有兜底', buildNotifyText('pwsh', '').text.includes('(无说明)'))
}

// ---- ② 转人工触发通知 ----
console.log('② 转人工路径弹通知')
{
  writeConfig()
  rmSync(notifyLog, { force: true })
  const host = makeHost(() => text('RISKY:credential'))
  const out = await host.request('修改工作区外的凭据配置')
  check('审批交回人工', out === 'allowed-once')
  await sleep(700)
  const log = readLog()
  check('通知已发出', log.length === 1, `实际 ${log.length} 条`)
  check('通知标题正确', log[0]?.title === 'DSH 需要你授权', log[0]?.title)
  check('通知含工具名', log[0]?.tool === 'edit')
  check('通知含操作理由', /修改工作区外的凭据配置/.test(log[0]?.text || ''), log[0]?.text)

  // ---- ③ 同一条去重 ----
  await host.request('修改工作区外的凭据配置')
  await sleep(700)
  check('相同通知 10 秒内去重', readLog().length === 1, `实际 ${readLog().length} 条`)
}

// ---- ④ 自动放行不通知 ----
console.log('④ 自动放行路径不通知')
{
  writeConfig({ allowRules: [{ tool: 'edit', mode: 'danger-full-access', contains: 'd:\\workspace\\', description: 'D:\\workspace 整树' }] })
  rmSync(notifyLog, { force: true })
  const host = makeHost(() => text('SAFE'))
  const out = await host.request('改 D:\\workspace 下的文件')
  check('按规则自动放行', out === 'allowed-once')
  await sleep(500)
  check('未弹通知', readLog().length === 0, `实际 ${readLog().length} 条`)
}

// ---- ⑤ 关闭开关 ----
console.log('⑤ notify.enabled=false 不通知')
{
  writeConfig({ notify: { enabled: false } })
  rmSync(notifyLog, { force: true })
  const host = makeHost(() => text('RISKY:credential'))
  await host.request('改工作区外的凭据（关闭通知）')
  await sleep(700)
  check('未弹通知', readLog().length === 0, `实际 ${readLog().length} 条`)
}

rmSync(home, { recursive: true, force: true })
if (failed > 0) {
  console.error(`\n${failed} 项断言失败`)
  process.exit(1)
}
console.log('\n全部断言通过')
