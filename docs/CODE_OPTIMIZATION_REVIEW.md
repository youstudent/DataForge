# DataForge 代码优化分析报告

**日期：2026-11-27｜范围：`client/`｜目标：性能、结构、可维护性和工程效率**

## 结论

项目功能已经较完整，安全边界和测试基础也比一般桌面工具成熟。当前最值得投入的优化不是零散的语法调整，而是四个结构性问题：

1. 渲染层首包过大，所有功能页面和重量级组件静态进入同一个 bundle。
2. 表格数据、查询结果和流式消息仍以完整数组驱动，数据量增大后会触发重复计算和 Vue 响应式开销。
3. Electron 主进程承担了过多职责，数据库驱动、IPC 注册、文件存储和长任务边界缺少统一抽象。
4. MySQL、SQLite、Redis 三套驱动存在明显的生命周期、错误处理和结果归一化重复代码。

推荐顺序：先做首包和表格渲染，再拆主进程与驱动抽象，最后统一存储和测试度量。

## 一、优先级 P0：直接影响体验

### P0-1：拆分首屏 bundle 和功能模块

**现状：** `App.vue` 静态导入数据库工作区、AI、运维、接口测试、设置和多个重量级组件。[App.vue:13](client/src/App.vue#L13) 到 [App.vue:24](client/src/App.vue#L24)。因此用户只打开数据库工作区，也会加载接口测试、运维、AI 和设置模块。

**实测：** `npm run build` 生成：

- JavaScript：`1,482.99 kB`，gzip `449.03 kB`
- CSS：`226.59 kB`，gzip `35.98 kB`
- 构建耗时：约 `37.85 s`
- Vite 已提示存在超过 `500 kB` 的 chunk

**优化方案：**

- 用 `defineAsyncComponent(() => import(...))` 延迟加载 `OpsPage`、`ApiTestPage`、`SettingsPage` 和 AI 面板。
- 将表设计器、抓包、压测、Redis 管理等低频模块单独切 chunk。
- 将只在编辑器使用的 CodeMirror、ExcelJS 和 xterm 依赖延后加载。
- 用构建产物报告持续检查 chunk 体积，而不是仅调高 `chunkSizeWarningLimit`。

**预期收益：** 首次启动减少解析、编译和内存占用；切换到低频功能时才承担对应加载成本。

### P0-2：表格数据改为虚拟滚动和预计算展示模型

**现状：** `TableDataGrid.vue` 在 `displayRows` 中遍历全部结果行并为每行构造一个展示对象。[TableDataGrid.vue:164](client/src/features/mysql/TableDataGrid.vue#L164)。模板又在每个单元格中重复调用 `cellOf(...)`，当前渲染路径会把行数乘列数的工作交给 Vue 模板执行。[TableDataGrid.vue:1163](client/src/features/mysql/TableDataGrid.vue#L1163)、[TableDataGrid.vue:1219](client/src/features/mysql/TableDataGrid.vue#L1219)。

**问题：** 当查询结果接近后端允许的 100,000 行上限，排序、选择、草稿修改或单元格更新都会触发大数组遍历；DOM 行数也会随数据量增长。即使当前普通分页限制了多数场景，查询结果标签仍可能携带大量行。

**优化方案：**

- 采用固定行高的虚拟列表，只渲染可视窗口附近的行。
- 将 `cellOf`、行 key、草稿状态和可见列映射预计算到 `computed` 数据模型中。
- 避免在模板中对同一单元格重复求值，编辑状态使用明确的 cell key 映射。
- 对结果集设置前端内存预算，超过阈值时提供“继续加载”或转为服务端分页。
- 将“原始结果”“显示结果”“草稿变更”分离，避免对整个结果数组做深层响应式追踪。

### P0-3：减少表数据页的 COUNT 查询和深分页成本

**现状：** `tablePage` 默认先执行分页查询，再执行 `SELECT COUNT(*)`。[db.cjs:504](client/electron/db.cjs#L504)、[db.cjs:525](client/electron/db.cjs#L525)、[db.cjs:531](client/electron/db.cjs#L531)。带筛选条件的大表上，COUNT 可能比取当前页更慢；`OFFSET` 越大，数据库扫描和丢弃的记录越多。

**优化方案：**

- 列表查询使用 `LIMIT pageSize + 1` 判断是否有下一页，默认不计算精确总数。
- 将精确 COUNT 改为用户主动请求或低频刷新，并缓存筛选条件对应的结果。
- 对有主键的表优先提供基于游标的分页，使用最后一条主键值代替大 OFFSET。
- 对可安全估算的表使用 `information_schema.TABLES.TABLE_ROWS`，界面明确标注“估算”。
- 继续保留现有 `skipCount`，但把它扩展为可配置的分页策略，而不是只在非首屏跳过 COUNT。

## 二、优先级 P1：结构性重构

### P1-1：拆分过大的主进程和数据库模块

**现状：** `main.cjs` 约 1,117 行、`db.cjs` 约 3,478 行、`sqlite.cjs` 约 1,895 行。`main.cjs` 同时负责窗口生命周期、协议、IPC、确认框、凭据、代理、抓包、AI、导出和数据库路由。[main.cjs:1](client/electron/main.cjs#L1) 到 [main.cjs:28](client/electron/main.cjs#L28)。

**优化方案：**

- `main.cjs` 只保留启动、窗口和模块装配。
- 按领域拆分 IPC 注册：`ipc/database.cjs`、`ipc/files.cjs`、`ipc/ai.cjs`、`ipc/ops.cjs`、`ipc/network.cjs`。
- 数据库模块按职责拆为 `connection`、`query-stream`、`metadata`、`table-editor`、`import-export`。
- 每个模块导出稳定的 command/query API，避免主进程直接知道内部状态结构。
- 为每类长任务统一 `TaskContext`、取消、进度和错误转换接口。

**收益：** 降低变更影响范围，减少 IPC handler 之间的隐式耦合，也让单元测试不必加载完整 Electron 主进程。

### P1-2：统一 MySQL、SQLite、Redis 驱动接口

**现状：** 三个驱动都有各自的连接 Map、活动查询状态、值归一化、错误返回、流式查询和关闭逻辑。`db.cjs` 有 98 个函数，`sqlite.cjs` 有 80 个函数，重复模式明显，例如 `normalizeValue`、`entry.active`、流式 `query.on('result')`、取消和 `fail(error)`。

**优化方案：**

- 定义内部 `DriverConnection`、`QueryStream`、`TableMetadata`、`QueryResult` 接口。
- 抽出共享的 `normalizeValue`、批量推送、取消状态机、错误分类和连接清理工具。
- 驱动只实现差异部分：SQL 方言、元数据查询、事务能力和 Redis 命令协议。
- 以能力声明替代散落的 `if (source === ...)`：如 `supportsTransactions`、`supportsTableEdit`、`supportsStreaming`。
- 统一连接关闭语义，确保异常、窗口关闭和应用退出都能清理 SSH、Socket、数据库连接和定时器。

### P1-3：给 IPC 载荷建立运行时 schema

**现状：** preload 暴露大量裸 IPC 方法，主进程 handler 直接接收 `payload` 并在各业务函数中逐字段检查。[preload.cjs:15](client/electron/preload.cjs#L15) 到 [preload.cjs:90](client/electron/preload.cjs#L90)。

**问题：** 参数校验分散，错误格式不完全一致；新增字段容易出现渲染层、preload 和主进程之间的隐式兼容问题。TypeScript 类型也无法约束来自 IPC 的真实运行时数据。

**优化方案：**

- 为高风险和高频通道建立集中 schema，例如连接、查询、文件令牌、AI 提案和导出。
- 统一返回 `{ ok, data?, error?, code? }`，不要让每个模块自由组合返回字段。
- 让 schema 同时生成 TypeScript 类型和测试样例，减少手写重复定义。
- 对枚举、字符串长度、数组上限和数字范围统一处理。

### P1-4：AI 只读查询减少连接创建和重复初始化

**现状：** AI 只读查询每次会打开独立 session，设置 `MAX_EXECUTION_TIME`，开启事务，执行查询，再回滚并关闭。[db.cjs:3295](client/electron/db.cjs#L3295) 到 [db.cjs:3407](client/electron/db.cjs#L3407)。

**优化方案：**

- 为每个连接维护受控的只读 session 或小型连接池，设置最大空闲时间和并发上限。
- 将会话初始化、只读事务和清理封装成可复用的 `ReadonlySession`。
- 查询取消只取消对应 session，不影响普通编辑器连接。
- 对连续工具调用复用元数据和数据库版本信息，减少重复查询。
- 记录连接创建、查询等待和数据库执行三个耗时维度，确认池化是否真的改善体验。

## 三、优先级 P1/P2：前端状态和本地存储

### P1-5：避免深层 watch 驱动的频繁序列化

**现状：** 工作区对 `connections` 和 `history` 使用 deep watch 并直接 `JSON.stringify` 写入存储。[workspace.ts:479](client/src/features/mysql/workspace.ts#L479)、[workspace.ts:538](client/src/features/mysql/workspace.ts#L538)。标签持久化虽然已经做了 400ms 防抖，但仍会在状态变化后重建整个标签快照。[workspace.ts:492](client/src/features/mysql/workspace.ts#L492)。

**优化方案：**

- 连接、历史、标签分别使用版本号和增量写入，只保存变化项。
- 使用统一的 `StorageRepository`，集中处理 debounce、迁移、大小上限和写失败。
- 对历史记录采用环形队列，避免每次新增都 `unshift` 再 `slice`。
- 对大 SQL 文本和查询结果不参与深层响应式持久化。
- 在窗口关闭时做一次 flush，避免 debounce 定时器尚未执行导致数据丢失。

### P1-6：统一本地 JSON 存储实现

**现状：** `config.cjs`、`api-store.cjs`、`api-globals.cjs`、`api-cookies.cjs`、`credentials.cjs` 和 `path-grants.cjs` 分别实现读取、JSON 解析、临时文件、重命名和错误处理。[config.cjs:9](client/electron/config.cjs#L9)、[api-store.cjs:53](client/electron/api-store.cjs#L53)、[api-globals.cjs:128](client/electron/api-globals.cjs#L128)、[api-cookies.cjs:70](client/electron/api-cookies.cjs#L70)。

**优化方案：**

- 抽出 `atomic-json-store.cjs`，统一版本迁移、临时文件命名、并发写保护、大小限制和损坏恢复。
- 对频繁变更的数据采用单个 SQLite 存储或 append-only journal，避免重复全量序列化。
- 对需要加密的字段在 repository 层完成 seal/open，业务模块只处理明文模型。
- 为存储层增加“写入失败、进程中断、并发写、旧版本迁移”的统一测试。

## 四、优先级 P2：构建与维护性

### P2-1：缩小 CSS 和 Tailwind 构建范围

**现状：** `src/assets/main.css` 约 238 KB，生产 CSS 约 226 KB；构建日志显示 Tailwind 处理占构建耗时约 35.8 秒，约占总耗时 95%。

**优化方案：**

- 按基础样式、数据库工作区、运维、接口测试拆分 CSS 入口或使用组件级样式。
- 检查动态 class 拼接，减少无法被静态分析而被整体保留的规则。
- 清理重复的颜色、间距、控件状态和组件变体，集中到设计 token。
- 为低频页面配合异步组件拆分 CSS，验证是否能降低首屏样式解析成本。

### P2-2：减少超大 Vue 单文件组件

**现状：** `ApiTestPage.vue` 约 1,851 行，`ObjectSidebar.vue` 约 1,790 行，`OpsPage.vue` 约 1,269 行，`TableDataGrid.vue` 约 1,268 行，`AiPanel.vue` 约 1,504 行。

**优化方案：**

- 页面组件只负责布局和状态编排，把表单、列表、弹窗、结果视图拆成子组件。
- 把请求归一化、快捷键、表格选择、拖拽调整列宽等逻辑移到 composable 或纯函数模块。
- 把复杂的 SQL / DDL 构造器继续保持纯函数，并为输入输出定义类型，避免在 Vue 文件内混合业务规则。
- 每次拆分以“状态输入 + 事件输出”为边界，避免仅按文件长度机械拆分。

### P2-3：增加性能基准和构建门槛

当前测试覆盖功能正确性较多，但没有看到针对以下指标的自动门槛：

- 10,000 / 100,000 行表格的首屏渲染和滚动耗时。
- 100 列、复杂筛选和多列排序的响应时间。
- 生产首包、最大 chunk、CSS 总量和构建耗时。
- 连续 AI 工具调用的连接创建次数和查询等待时间。
- 深层状态更新时的序列化次数和写入耗时。

建议在 CI 中保存构建统计，设置软门槛；性能回归只需要在关键路径上做少量合成基准，不必一开始引入完整端到端性能平台。

## 五、建议实施顺序

1. **第一阶段：** 异步加载低频页面和重量级依赖；表格引入虚拟滚动；补首包和大数据集基准。
2. **第二阶段：** 抽出统一存储、IPC schema 和任务上下文；先改高频查询与文件通道，保持业务行为不变。
3. **第三阶段：** 统一数据库驱动接口，重构 `db.cjs` / `sqlite.cjs` 的流式查询和生命周期代码。
4. **第四阶段：** 拆分大 Vue 组件、清理 CSS token，并把构建体积和性能指标接入 CI。

## 验证记录

- `npm run build`：类型检查通过，Vite 构建成功。
- 构建产物：JavaScript `1,482.99 kB`，CSS `226.59 kB`；Vite 报告存在大于 `500 kB` 的 chunk。
- 本报告只提出优化建议，没有修改业务代码。
