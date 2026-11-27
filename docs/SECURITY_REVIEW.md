# DataForge 安全审查报告

**日期：2026-11-27｜应用版本：0.1.0｜结论：4 项高风险，8 项中风险**

**发布建议：** 在高风险项关闭前，不建议连接生产数据库、用真实敏感凭据调试 API，或通过 AI 分析敏感数据。现有沙箱、IPC 来源检查和 Windows 打包加固有价值，但没有覆盖出站凭据转发、数据库服务端身份、AI 数据外发和写入目标授权。未确认无需前置条件的远程代码执行，也不据此排除其他问题。

## 1. 范围与判定

- 审查当前工作区源码和锁文件：Electron 主进程、preload、Vue、MySQL / Redis / SQLite、SSH / SFTP、接口调试与压测、HTTPS 抓包、AI、凭据持久化、CI 和现有 Windows 打包产物。工作区根目录不是 Git 仓库，报告未绑定到 Git 提交。
- 威胁模型包括不可信服务端、主动网络对手、受控或异常的模型输出、已能调用应用桥的受损渲染层，以及可读取应用文件或备份的主体。普通网页不能因此被视为拥有应用 IPC 权限。
- 分级依据是影响、触发条件和使用场景，不是 CVSS 分数。以下发现有源码证据；未运行攻击复现，未连接用户的数据库、SSH 主机或抓包代理。

## 2. 高风险发现

### H-01：跨源重定向会重新发送认证头和请求体

**证据：** API 调试每一跳都复制原始请求头，并继续使用原请求方法和请求体，包含手填的 `Authorization` / `Cookie` 以及已拼装的 multipart 文件。自动 Cookie 按目标重选并不影响显式字段。压测虽然会在部分状态码下清空请求体，但仍复用原始头，且保留方法的跳转也会保留请求体。[http.cjs:287](client/electron/http.cjs#L287)、[http.cjs:339](client/electron/http.cjs#L339)、[loadtest.cjs:161](client/electron/loadtest.cjs#L161)。

**影响与条件：** 用户向接口发送有认证或文件的请求，接口或其网关返回跨源跳转时，目标可能收到不属于它的凭据、业务数据或文件，也可能收到未预期的写请求。压测确认只展示起始目标，不能作为跨源压测授权。

**修复与验收：** 两个模块共享跳转策略。默认不跟随跨源跳转和 HTTPS 降级；跨源放行时，禁止自动携带原认证头、自定义令牌、请求体或文件，并单独确认压测目标。测试同源、跨主机、跨端口、协议变化、303 和 307/308。

### H-02：MySQL TLS 的“校验证书与主机名”没有验证服务器身份

**证据：** UI 承诺校验证书与主机名，但应用只传 `rejectUnauthorized`。锁定且已安装的 `mysql2@3.24.6` 另外读取 `ssl.verifyIdentity`；该值未启用时，驱动使用空的身份校验函数。[ConnectionDialog.vue:468](client/src/features/mysql/ConnectionDialog.vue#L468)、[db.cjs:115](client/electron/db.cjs#L115)、[package-lock.json:5743](client/package-lock.json#L5743)、本机安装的 [mysql2/base/connection.js:429](client/node_modules/mysql2/lib/base/connection.js#L429)。

**影响与条件：** 启用 TLS 和校验的用户仍可能连接到持有受信 CA 签发、但与配置主机名不匹配证书的对端。要产生影响，还需连接被导向该对端；不是任意自签名证书都会被接受。

**修复与验收：** 默认同时启用证书链和身份校验；单独验证 IP 地址的 SAN 校验以及 SSH 隧道后的目标身份。证书与指定 DNS 名或 IP 不匹配时，应在认证前失败。

### H-03：AI 表屏蔽和列脱敏不能作为数据外发安全边界

**证据：** 表屏蔽匹配 SQL 原文，不解析实际依赖；脱敏按结果列名判定。MySQL 和 SQLite 的查询结果映射都丢弃了列来源，无法可靠处理别名、表达式或间接对象。工具结果随后加入发往模型的消息。[ai.cjs:175](client/electron/ai.cjs#L175)、[ai.cjs:662](client/electron/ai.cjs#L662)、[db.cjs:3352](client/electron/db.cjs#L3352)、[sqlite.cjs:377](client/electron/sqlite.cjs#L377)、[ai.cjs:1154](client/electron/ai.cjs#L1154)。

**影响与条件：** 用户启用 AI、连接账号能读敏感数据、模型执行工具查询时，配置为屏蔽的来源或应脱敏的值仍可能进入发给模型提供方的请求。只读事务限制写入，不限制泄露。原项目审计把部分漏匹配记为设计取舍；若承诺“禁止 AI 访问”，当前实现不足以兑现。

**修复与验收：** 用专用最小权限 AI 账号和明确授权的视图约束实际读取范围。默认不发送原始行，只有可追溯到已授权字段的数据才可自动外发；无法解析的结果拒绝或逐次确认。对别名、表达式、限定标识符、视图和未知来源检查实际模型请求内容。

### H-04：AI 写提案的确认没有绑定实际写入目标

**证据：** 提案记录可复用的 `connectionId`，展示的库名优先取渲染层传入的上下文；审批后按该 ID 重新选择驱动和连接，没有核对连接实例或实际目标库。MySQL 在现有连接上直接执行 SQL。一部分写提案只由渲染层发起批准，不进入主进程确认。[ai.cjs:709](client/electron/ai.cjs#L709)、[ai.cjs:1127](client/electron/ai.cjs#L1127)、[main.cjs:859](client/electron/main.cjs#L859)、[ai.cjs:1227](client/electron/ai.cjs#L1227)、[db.cjs:3412](client/electron/db.cjs#L3412)。

**影响与条件：** 有待审批提案且连接被复用，或显示上下文与实际执行库不同，用户确认的目标可能与写入目标不一致。受损渲染层还可以替用户批准不要求主进程确认的提案。影响受数据库账号权限限制。

**修复与验收：** 在主进程把审批绑定到连接实例、驱动、已解析的数据库或文件以及 SQL 摘要，重连或目标变更立即作废；默认所有 AI 写入均由主进程确认。覆盖不同默认库、限定库名、重连和重复消费。

## 3. 中风险发现

| 编号 | 证据与影响 | 修复方向 |
| --- | --- | --- |
| M-01 SSH 吊销不优先 | [ssh-host-key.cjs:105](client/electron/ssh-host-key.cjs#L105) 跳过 `@revoked`，但 [实际校验:192](client/electron/ssh-host-key.cjs#L192) 未优先拒绝被吊销的密钥；若同一密钥另有可信条目仍可匹配，仅有吊销记录时也可能走首次信任。[移除逻辑:145](client/electron/ssh-host-key.cjs#L145) 会重写共享 `known_hosts` 中匹配的整行，可能影响同一行覆盖的其他主机。 | 独立保存应用信任记录，区分普通密钥、CA 和吊销条目；吊销优先，不得通过普通信任操作解除。 |
| M-02 API Cookie 跨域污染 | [api-cookies.cjs:137](client/electron/api-cookies.cjs#L137) 接受任意 `Domain`，没有验证与响应主机匹配，也不拒绝公共后缀；[写入逻辑:180](client/electron/api-cookies.cjs#L180) 可覆盖或删除同标识记录，[发送逻辑:219](client/electron/api-cookies.cjs#L219) 按污染后的范围自动附带 Cookie。 | 使用成熟 Cookie Jar，按工作区隔离，覆盖不相关域、公共后缀及安全 Cookie 的来源约束。 |
| M-03 HTTP 目标策略未校验实际对端 | [net-policy.cjs:42](client/electron/net-policy.cjs#L42) 只检查 URL 主机字符串；[HTTP 请求:139](client/electron/http.cjs#L139) 与 [压测请求:79](client/electron/loadtest.cjs#L79) 后续交由 Chromium 连接。域名解析结果不受策略约束，不能兑现阻断链路本地和元数据对端的承诺。 | 在拨号或受控出口校验对端并绑定结果，覆盖 DNS、地址规范化、代理和逐跳跳转；将内网调试权限与保留地址策略分开。 |
| M-04 敏感材料仍可明文落盘 | 自定义接口 Cookie 罐直接写入 [持久化文件](client/electron/api-cookies.cjs#L70)，不受 Chromium Cookie 加密 fuse 保护。API 凭据和 AI 会话使用的 [secret-box.cjs:27](client/electron/secret-box.cjs#L27) 在加密不可用或报错时保留明文；[mitm.cjs:44](client/electron/mitm.cjs#L44) 允许明文保存抓包根 CA 私钥。能读取用户目录或备份的主体可能获取秘密；已被信任且有效的根 CA 私钥风险尤其高。 | 无可靠密钥后端时只保留内存或拒绝持久化，根 CA 私钥禁止明文降级。检查 Linux 后端是否可靠，安排旧明文清理和必要的凭据 / CA 轮换。 |
| M-05 AI 接口允许明文传输，消息未绑定重定向目标 | [ai.cjs:120](client/electron/ai.cjs#L120) 允许 HTTP 地址；[对话:865](client/electron/ai.cjs#L865) 和 [连接测试:993](client/electron/ai.cjs#L993) 发送 Bearer，且对话还包含消息。fetch 自动跳转时，绑定初始端点不能保证消息体只发给初始源；本项不以跨源 `Authorization` 被保留为前提。 | 默认要求 HTTPS，仅为显式本地开发保留例外；禁用自动跳转或逐跳验证，禁止跨源重发敏感报文。 |
| M-06 SQLite 选文件授权仅保护初次连接 | [main.cjs:407](client/electron/main.cjs#L407) 检查初始数据库路径，但 [查询入口:405](client/electron/sqlite.cjs#L405) 直接将 SQL 交给 SQLite，支持额外挂载，未将 SQLite 内部文件操作纳入授权。受损渲染层在已有连接时可能突破原选择范围。 | 在驱动层约束 SQL 产生的额外挂载和文件写入，另设原生文件选择通道。持久授权同时验证真实文件身份。 |
| M-07 不可信协议数据可耗尽主进程资源 | [capture.cjs:59](client/electron/capture.cjs#L59) 只限制压缩输入，同步解压无展开体积上限。[redis.cjs:111](client/electron/redis.cjs#L111) 的 RESP 嵌套、元素和报文大小缺乏约束，[接收逻辑:193](client/electron/redis.cjs#L193) 持续拼接输入且未捕获解析抛错。开启抓包或连接不可信 Redis 时，可能导致主进程卡顿或退出。 | 抓包限制展开和记录总字节数，移出主线程；Redis 设置帧大小、嵌套深度和元素上限，协议错误时仅关闭对应连接。 |
| M-08 CI 的依赖与产物身份门禁存在盲区 | [ci.yml:70](.github/workflows/ci.yml#L70) 排除 dev 依赖，[package.json](client/package.json) 却将随产品交付的 Electron 运行时列为 dev 依赖；[build.yml:30](.github/workflows/build.yml#L30) 明确输出未签名开发包，也使用可移动的 Action 标签。Windows fuse 校验不能证明发布者身份。 | 保留 npm 审计，另对 Electron / Chromium / Node 和打包工具链做发布门禁；固定 Action 提交，公开发布前配置平台签名、公证和可核查的构建来源。 |

## 4. 已有防护与边界

- 主窗口禁用 Node integration，开启 context isolation 和 sandbox，集中校验 IPC 来源并拦截应用外导航。没有确认渲染层注入入口；但来源检查不能证明调用出自真实用户操作。[main.cjs:93](client/electron/main.cjs#L93)、[main.cjs:279](client/electron/main.cjs#L279)、[main.cjs:330](client/electron/main.cjs#L330)。
- MySQL 设计器有一次性预览令牌并重算变更计划，但当前 `db:table-design-apply` 没有调用主进程确认，SQLite 设计器入口也没有。原项目审计称设计应用已走主进程确认，与这里的实现不一致。预览令牌证明内容一致，不证明用户授权。[main.cjs:480](client/electron/main.cjs#L480)、[db.cjs:1782](client/electron/db.cjs#L1782)。
- MySQL 的 AI 查询若无法启用只读事务，会退回普通事务。建议在 AI 数据边界加固时一并改为失败即停止，避免异常时弱化只读约束。[db.cjs:3315](client/electron/db.cjs#L3315)。

## 5. 本次验证与交付门槛

| 验证 | 本次结果 |
| --- | --- |
| `npm run verify` | 类型检查通过；168 项测试，167 通过、0 失败、1 跳过。未启用真实 MySQL 集成套件。 |
| `npm audit --omit=dev`（官方 npm registry） | 生产依赖报告 0 条；不代表 Electron 运行时、构建工具或应用源码没有漏洞。 |
| `npm audit --include=dev`（同一 registry） | 报告 6 个中危受影响依赖条目，归于同一 `minimatch` 公告 `GHSA-g3hv-75wg-m249` 的传递影响；0 高危、0 严重。 |
| `node scripts/check-packaged-fuses.cjs` | 现有 Windows `DataForge.exe`（1 个产物）通过；未重新构建，不能证明产物与当前源码一致，也未验证签名或其他平台。 |
| 未实测 | Electron 专项自检、真实 MySQL、跨平台签名和各项安全发现的专项复测。 |

1. **先关闭 4 项高风险。** 发布验收应检查实际发出的凭据与消息、TLS 对端身份及写入目标与审批的绑定。
2. **相邻问题并行修复。** API Cookie 与出站策略（M-02、M-03）、明文存储与 AI 传输（M-04、M-05）。
3. **公开分发前单独验收。** 验证 SSH 吊销、SQLite 文件授权、协议资源限制和发布签名。所有回归在隔离环境使用模拟服务和合成凭据。
