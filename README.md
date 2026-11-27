# DataForge

DataForge 是一个基于 Electron 的桌面数据库与接口调试工作台，把「连数据库、写 SQL、改数据、调接口、上服务器」这几件日常开发运维的事收进同一个窗口。

界面使用 Vue 3 + TypeScript 构建，数据库连接、SQL 执行、SSH、抓包等能力全部在 Electron 主进程（Node.js）中本地完成，不依赖独立部署的服务端，因此在 Windows / macOS / Linux 上安装即用，数据不出本机。

## 功能特性

### 数据工作区

- **多数据源**：MySQL（TCP / SSH 隧道 / 自定义 CA 与 TLS）、SQLite（本地文件，基于 Node 内置 `node:sqlite`）、Redis（原生 RESP 协议，支持 STRING / HASH / LIST / SET / ZSET / STREAM 等类型浏览与编辑）。PostgreSQL 已在数据源模型中预留。
- **对象树**：按连接 → 库 → 表 / 视图 / 函数 / 存储过程分层浏览，支持搜索、右键菜单（新建查询、编辑结构、查看定义、复制名称等），连接断开后自动收起。
- **SQL 工作台**：CodeMirror 6 编辑器，支持语法高亮、库表字段补全、语句切分（执行选区 / 光标语句 / 整段脚本）、格式化、执行计划、多结果集展示、结果导出与查询历史。
- **表数据编辑**：分页浏览、筛选排序、单元格编辑与草稿管理，提交前生成 SQL 预览并按主键 / 唯一键做行锁与原始值校验；InnoDB 整批在同一事务中提交，MyISAM 等非事务引擎逐条生效并在失败时明确提示无法回滚。
- **结构与建库**：新建库 / 表 / 视图，表结构设计器生成 DDL 预览，支持改字符集、改字段与索引定义。
- **导入导出**：CSV / Excel（xlsx）/ JSON 流式导入导出，支持冲突处理策略与进度反馈。

### 接口测试

- HTTP 请求构造：参数、请求头、请求体（JSON / 表单 / 原始 / 文件上传）、授权（Bearer / Basic）、环境变量与全局变量、动态变量。
- 断言与提取：状态码、响应体、JSON 路径、耗时等断言，以及变量提取供后续请求复用。
- 批量执行、测试用例集合、接口压测与报告。
- **抓包调试**：内置 MITM 代理，可对目标域名抓取 HTTP/HTTPS 请求并直接复盘为请求；根证书私钥使用系统安全存储加密。

### AI 助手

- 侧边栏 AI 对话，可引用当前连接 / 库 / 表作为上下文，生成 SQL 并一键插入编辑器。
- 写操作会请求确认；支持 OpenAI、DeepSeek、Ollama 等 OpenAI 兼容接口，Key 加密保存。

### 运维

- SSH 远程连接管理（密码 / 私钥认证），主机指纹校验防中间人攻击。
- 服务器概览、交互式终端（xterm.js）、文件浏览与操作、操作审计记录。

### 桌面体验

- 浅色 / 暗色 / 跟随系统主题，强调色与字号可调；侧边 / 顶部两种导航布局。
- 全局搜索（命令面板）、快捷键、系统托盘、开机自启动、单实例运行。
- 更新检查：配置更新源后启动时静默检查，有更新提示手动安装。

## 技术栈

| 层次 | 选型 |
| --- | --- |
| 桌面框架 | Electron 45（`contextIsolation` + `sandbox`，关闭 `nodeIntegration`，preload 白名单 IPC） |
| 前端框架 | Vue 3.5、TypeScript 5.9、Pinia 3、Vue Router 免路由（视图由 `App.vue` 状态切换） |
| 构建工具 | Vite 8、`@vitejs/plugin-vue`、Tailwind CSS 4、vue-tsc |
| UI 组件 | reka-ui、shadcn-vue 风格本地组件、lucide-vue-next 图标、tailwind-merge / clsx |
| SQL 编辑器 | CodeMirror 6、`@codemirror/lang-sql`、自研补全与执行计划支持 |
| 数据表格 | TanStack Table v8（虚拟滚动按需启用） |
| 终端 | xterm.js + `@xterm/addon-fit` |
| 数据库驱动 | `mysql2`（MySQL）、`node:sqlite`（SQLite）、自研 RESP 客户端（Redis） |
| 远程与网络 | `ssh2`（SSH 会话 / 隧道）、Node `net` / `tls` / `http` 自研 MITM 抓包 |
| 文件与导出 | `exceljs`（xlsx 流式读写）、`node-forge`（根证书签发） |
| 本地存储 | Electron `safeStorage` 加密凭据、版本化本地配置、SQLite 历史与草稿 |
| 质量与打包 | ESLint、Prettier、node:test 单元 / 集成测试、GitHub Actions、electron-builder（NSIS / dmg / AppImage / deb） |

## 目录结构

```
.
├── client/                  # 桌面应用（唯一工程目录）
│   ├── electron/            # 主进程：窗口、IPC、数据库与网络能力
│   │   ├── main.cjs         # 应用入口、窗口、托盘、菜单、协议注册
│   │   ├── preload.cjs      # contextBridge 白名单 API
│   │   ├── ipc/             # IPC 通道注册（app / db / files / net / ops / ai / update）
│   │   ├── db.cjs           # MySQL 连接池、SQL 执行、表元数据与事务提交
│   │   ├── sqlite.cjs       # SQLite 文件数据库实现
│   │   ├── redis.cjs        # Redis 协议客户端
│   │   ├── ops.cjs          # SSH 会话、终端、文件与审计
│   │   ├── mitm.cjs         # 抓包代理
│   │   ├── secret-box.cjs   # safeStorage 凭据加解密
│   │   └── ...              # 导入导出、更新、路径授权、网络策略等
│   ├── src/                 # 渲染层
│   │   ├── App.vue          # 壳层：标题栏、图标栏、工作区 / 设置 / 接口测试 / 运维
│   │   ├── components/      # 通用组件（命令面板、弹窗、右键菜单、状态栏等）
│   │   ├── features/
│   │   │   ├── mysql/       # 数据工作区：对象树、编辑器、结果网格、表设计、AI 面板
│   │   │   ├── test/        # 接口测试：请求、断言、用例、压测、抓包
│   │   │   ├── ops/         # 运维：服务器概览、终端、文件、审计
│   │   │   └── settings/    # 设置页与全局设置状态
│   │   ├── lib/             # IPC 桥接、平台快捷键、本地存储、任务管理
│   │   └── assets/          # 全局样式与主题变量
│   ├── test/                # 主进程逻辑、SQL、安全策略等单元 / 集成测试
│   ├── scripts/             # 开发启动、冒烟测试、打包校验
│   └── build/               # 打包图标等资源
├── docs/                    # 需求、技术栈、审计与安全评审文档
└── .github/workflows/       # CI（类型检查、Lint、单测、构建、依赖审计）与打包流水线
```

## 快速开始

环境要求：**Node.js 24+**（使用内置 `node:sqlite`）、npm 10+。

```bash
cd client
npm install
npm run electron:dev      # 启动 Vite + Electron 开发环境（127.0.0.1:5173）
```

仅调试渲染层界面（无数据库能力）可用 `npm run dev`，浏览器打开 `http://127.0.0.1:5173`。

### 常用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run electron:dev` | 开发模式启动桌面应用 |
| `npm run build` | 类型检查 + 构建渲染层到 `dist/` |
| `npm run electron:build` | 构建并打当前平台安装包（默认 Windows） |
| `npm run electron:build:win` / `:mac` / `:linux` | 指定平台打包，产物在 `release/` |
| `npm run typecheck` | `vue-tsc` 类型检查 |
| `npm run lint` / `lint:fix` | ESLint 检查 / 自动修复 |
| `npm run format` / `format:check` | Prettier 格式化 / 校验 |
| `npm test` | 主进程与集成测试（`node --test`） |
| `npm run test:renderer` | 渲染层纯逻辑单测 |
| `npm run test:mysql` | 针对真实 MySQL 的手工联调脚本 |
| `npm run verify` | Lint + 类型检查 + 全部测试 |
| `npm run smoke` / `verify:electron` / `check:fuses` | 冒烟测试、Electron 行为校验、打包产物 fuses 检查 |

## 测试与 CI

- `client/test/` 覆盖 SQL 切分与守卫、CSV / 导出、Redis、SQLite、凭据绑定、路径授权、网络策略、抓包策略、AI 隐私与写确认、IPC 通道、更新源等模块；设置 `DATAFORGE_TEST_MYSQL*` 环境变量后会额外运行真实 MySQL 集成用例。
- `.github/workflows/ci.yml` 在 MySQL 8 服务容器下执行类型检查、Lint、单测、渲染层单测、构建与生产依赖审计；`.github/workflows/build.yml` 负责各平台打包。

## 安全设计

- 渲染层禁用 Node 集成，开启 `contextIsolation` 与 `sandbox`，仅通过 preload 白名单与主进程通信，页面加载受 CSP 限制。
- 数据库密码、SSH 信息、AI Key、抓包根证书私钥等敏感数据经 `safeStorage` 加密后落盘，配置文件与日志不出现明文。
- 文件读写走授权路径（path grants），网络请求受网络策略与主机指纹校验约束；高风险 SQL 与 AI 写操作执行前需人工确认。

## 相关文档

- [需求说明](docs/MYSQL_REQUIREMENTS.md)
- [技术栈与架构](docs/MYSQL_TECH_STACK.md)
- [项目审计](docs/PROJECT_AUDIT.md)
- [代码优化评审](docs/CODE_OPTIMIZATION_REVIEW.md)
- [安全评审](docs/SECURITY_REVIEW.md)

## 版本

当前版本 **0.1.1**，产品名 `DataForge`，应用 ID `com.mysqlworkbench.client`，打包产物命名为 `DataForge-<version>-<os>-<arch>`。
