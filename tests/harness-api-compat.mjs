/**
 * DSH 宿主 API 兼容性回归测试（无框架，`node tests/harness-api-compat.mjs`）。
 *
 * 复现的第三次事故（2026-10-09 实测 dsh-web.log）：
 *   DSH 本体升级后 `permissionPresets.current()` 的签名由 `current(session.events)`
 *   变为 `current(session)`（读 session 的 permissions 投影），插件仍传事件数组，
 *   内部 `session.header` 读取 undefined 抛 TypeError → 被 catch 后直接 `return next()`
 *   → 插件整体静默退出，请求全部落到原生审批弹窗，且 audit/events 里一条记录都没有。
 *   同批 API 变化还有：Session 事件读取改为 snapshotEvents()、工作目录移到 header.cwd。
 *
 * 断言：
 *   ① 新签名 current(session)：插件正常介入（收到的是会话对象而非事件数组），路径规则生效
 *   ② 旧签名 current(events)：仍能介入（向后兼容，不因升级/回退两头不落地）
 *   ③ 两种签名都失败：不静默——审计写 SKIP 行，且审批交回人工
 *   ④ 预设不是 auto-approve：不介入（门控语义不变）
 *   ⑤ 会话事件从 snapshotEvents() 读取（tool/call 路径能被规则匹配到）
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'approval-gate-compat-'))
process.env.DSH_HOME = home
const dataDir = join(home, 'auto-approve')
mkdirSync(dataDir, { recursive: true })
const allowlistPath = join(dataDir, 'allowlist.json')
const auditPath = join(dataDir, 'audit.log')

function writeConfig() {
  writeFileSync(allowlistPath, JSON.stringify({
    version: 3,
    denyKeywords: [],
    allowRules: [{ tool: 'edit', mode: 'danger-full-access', contains: 'd:\\workspace\\', description: 'D:\\workspace 整树' }],
    denyRules: [],
    hardCategories: ['deletion', 'credential', 'remote', 'system', 'bulk'],
    riskyThreshold: 3,
    judgeTimeoutMs: 20000,
    learning: { enabled: false }
  }, null, 2), 'utf8')
}

const plugin = (await import('../src/index.mjs')).default

const TOOL_EVENT = {
  type: 'tool/call',
  data: { callId: 'call-compat', name: 'edit', arguments: JSON.stringify({ file_path: 'D:\\workspace\\svc\\Mapper.java' }) }
}

/** 新版会话对象：header + snapshotEvents()，没有 events / cwd 属性 */
function newSession() {
  return {
    id: 'session-new',
    header: { id: 'session-new', cwd: 'D:\\deepSeekHarnessWorkspace' },
    snapshotEvents: () => [TOOL_EVENT]
  }
}

/** 旧版会话对象：cwd + events 数组 */
function legacySession() {
  return { id: 'session-legacy', cwd: 'D:\\deepSeekHarnessWorkspace', events: [TOOL_EVENT] }
}

function makeHost(presetService, session) {
  const calls = []
  let approvalHandler = null
  const ctx = {
    llm: { stream(options) { calls.push(options); return (async function* () { yield { type: 'text-delta', text: 'SAFE' }; yield { type: 'finish', reason: { kind: 'stop' } } })() } },
    permissionPresets: presetService,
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
    request: () => approvalHandler({
      agent: { session },
      toolName: 'edit',
      reason: 'escalate sandbox to danger-full-access: Mapper 接口新增待收代付取数/回写/源明细四个方法，工程目录在工作区外。',
      callId: 'call-compat'
    }, async () => 'allowed-once')
  }
}

let failed = 0
const check = (name, cond, detail) => {
  if (cond) { console.log(`  ✓ ${name}`) } else { failed++; console.error(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ---- ① 新签名 current(session) ----
console.log('① 新版签名 current(session)：插件介入且路径规则生效')
{
  writeConfig()
  rmSync(auditPath, { force: true })
  let sawSessionObject = false
  const host = makeHost({ current: (arg) => {
    sawSessionObject = typeof arg?.snapshotEvents === 'function'
    if (!sawSessionObject) throw new TypeError("Cannot read properties of undefined (reading 'header')")
    return 'auto-approve'
  } }, newSession())
  const out = await host.request()
  check('传入的是会话对象（而非事件数组）', sawSessionObject)
  check('按路径规则自动放行', out === 'allowed-once')
  check('未调用判定模型（规则层短路）', host.calls.length === 0, `实际 ${host.calls.length} 次`)
  const audit = existsSync(auditPath) ? readFileSync(auditPath, 'utf8') : ''
  check('审计记录 rule 放行', /\(rule: D:\\workspace 整树\)/.test(audit), audit.trim().split('\n').pop())
}

// ---- ② 旧签名 current(events) 仍兼容 ----
console.log('② 旧版签名 current(events)：向后兼容')
{
  writeConfig()
  rmSync(auditPath, { force: true })
  let sawEventsArray = false
  const host = makeHost({ current: (arg) => {
    sawEventsArray = Array.isArray(arg)
    if (!sawEventsArray) throw new TypeError("Cannot read properties of undefined (reading 'header')")
    return 'auto-approve'
  } }, legacySession())
  const out = await host.request()
  check('回退到事件数组调用', sawEventsArray)
  check('按路径规则自动放行', out === 'allowed-once')
  check('未调用判定模型', host.calls.length === 0, `实际 ${host.calls.length} 次`)
}

// ---- ③ 两种签名都失败 → 不静默 ----
console.log('③ 两代签名都失败：审计留痕 + 交回人工')
{
  writeConfig()
  rmSync(auditPath, { force: true })
  const host = makeHost({ current: () => { throw new TypeError("Cannot read properties of undefined (reading 'header')") } }, newSession())
  const out = await host.request()
  check('审批交回人工（下游返回 allowed-once）', out === 'allowed-once')
  check('未调用判定模型（插件未介入）', host.calls.length === 0)
  const audit = existsSync(auditPath) ? readFileSync(auditPath, 'utf8') : ''
  check('审计写入 SKIP 行（API 漂移可见）', /SKIP\s+权限预设解析失败/.test(audit), audit.trim())
  check('SKIP 行带原始错误', /reading 'header'/.test(audit))
}

// ---- ④ 预设不是 auto-approve → 不介入 ----
console.log('④ 预设非 auto-approve：门控语义不变')
{
  writeConfig()
  rmSync(auditPath, { force: true })
  const host = makeHost({ current: () => 'workspace-write' }, newSession())
  const out = await host.request()
  check('交回人工', out === 'allowed-once')
  check('未调用判定模型', host.calls.length === 0)
  const audit = existsSync(auditPath) ? readFileSync(auditPath, 'utf8') : ''
  check('未写任何审计（不介入即不记录）', audit.trim() === '', audit.trim())
}

rmSync(home, { recursive: true, force: true })
if (failed > 0) {
  console.error(`\n${failed} 项断言失败`)
  process.exit(1)
}
console.log('\n全部断言通过')
