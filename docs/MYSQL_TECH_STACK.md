# MySQL 桌面管理工具技术栈

版本 v0.4 · 对应 [需求文档 v0.3](MYSQL_REQUIREMENTS.md)

## 1. 首版选型

采用 **Electron + Vue 3 + TypeScript + Go**，应用放在现有的 `client/` 目录。Electron 主进程（Node.js）负责桌面窗口、IPC 和 Go 子进程的生命周期，渲染进程运行 Vue 界面。Go 作为随安装包交付的 Sidecar，从用户电脑连接本机或远程 MySQL。Windows、macOS 和 Linux 共用界面及数据库业务逻辑，无需部署独立的 API 服务。 [Electron 架构](https://www.electronjs.org/docs/latest/tutorial/process-model) · [Electron 安全](https://www.electronjs.org/docs/latest/tutorial/security)

| 模块 | 选型 | 负责内容 |
| --- | --- | --- |
| 桌面框架 | Electron | 应用窗口、原生菜单、文件选择、主进程 IPC 与 Go 子进程管理 |
| 前端 | Vue 3、TypeScript、Vite、Pinia | 构建界面，管理标签页和未提交的编辑草稿 |
| UI | shadcn-vue、Tailwind CSS | 连接表单、对话框、菜单、分栏和统一样式 |
| SQL 编辑器 | CodeMirror 6、`@codemirror/lang-sql` | MySQL 语法高亮和选区，P1 接入对象名补全 |
| 数据表格 | TanStack Table for Vue | 表格列与排序状态。项目实现单元格编辑、选区和复制，长列表按需接入 TanStack Virtual |
| 本地后端 | Go、`context`、`encoding/json` | 数据库业务、会话管理、任务超时和消息序列化 |
| MySQL 驱动 | `database/sql`、`github.com/go-sql-driver/mysql` | 连接池、TLS、元数据读取、SQL 执行、参数绑定和事务 |
| 本地配置 | Electron `app.getPath('userData')`、版本化 JSON | 保存连接资料和应用设置 |
| 系统凭据 | `github.com/zalando/go-keyring` | 由 Go 通过平台凭据服务保存 MySQL 密码 |
| 测试与打包 | Vitest、`go test`、IPC 测试、electron-builder | 验证界面、数据库和进程通信，生成三平台安装包 |

首版接入 MySQL。开发与 CI 使用 Node.js 构建前端、electron-builder 打包、Go 工具链编译 Sidecar。前端依赖通过 npm 锁文件固定，Go 依赖通过 `go.mod` 与 `go.sum` 管理。开发启动使用 `npm run electron:dev`，打包使用 `npm run electron:build`。 [Electron 快速开始](https://www.electronjs.org/docs/latest/tutorial/quick-start) · [electron-builder](https://www.electron.build/) · [shadcn-vue 安装指南](https://shadcn-vue.com/docs/installation/vite) · [Go MySQL 驱动](https://github.com/go-sql-driver/mysql) · [CodeMirror SQL](https://github.com/codemirror/lang-sql) · [TanStack Table v8](https://tanstack.com/table/v8/docs/installation)

## 2. 应用架构

### 2.1 部署架构图

```mermaid
flowchart TB
    subgraph PC["用户电脑"]
        subgraph APP["桌面应用 · 同一个安装包"]
            UI["Vue 3 界面"]
            MAIN["Electron 主进程 · 窗口、IPC 与子进程管理"]
            GO["Go Sidecar · MySQL 客户端逻辑"]
            UI <-->|"IPC · contextBridge"| MAIN
            MAIN <-->|"标准输入输出 · JSON"| GO
        end
        CONFIG["本地配置 · JSON"]
        CREDENTIALS["系统凭据存储"]
        LOCAL[("本机 MySQL")]
        GO <-->|"读取与保存"| CONFIG
        GO <-->|"按需存取密码"| CREDENTIALS
        GO <-->|"本机连接"| LOCAL
    end
    REMOTE[("远程 MySQL")]
    GO <-->|"网络连接 · TLS"| REMOTE
```

本项目无需单独部署 API 服务。Go Sidecar 随应用安装，由 Electron 主进程启停，在用户电脑上处理连接、SQL 和事务。本机和远程 MySQL 都是用户选择连接的目标数据库。连接远程库时，用户电脑需要能通过网络或配置的 SSH 隧道到达目标库。 [Electron 进程模型](https://www.electronjs.org/docs/latest/tutorial/process-model) · [Node.js 子进程](https://nodejs.org/api/child_process.html)

### 2.2 组件与通信

| 部分 | 职责 |
| --- | --- |
| Vue 前端 `client/src/` | 对象树、编辑器、结果网格、标签页和编辑草稿 |
| Electron 桌面层 `client/electron/` | 主进程创建窗口、注册 IPC，启动随包交付的 Go 进程，通过 `webContents.send` 分批转发查询结果；preload 通过 `contextBridge` 暴露白名单方法 |
| Go 后端 `client/backend/` | 校验业务请求，管理配置、凭据、连接池、SQL 会话和事务 |
| Electron 与 Go 通信 | 通过标准输入和输出交换逐行 JSON，每条消息携带请求 ID。标准错误仅用于不含凭据的诊断日志 |

- 每个应用实例管理一个 Go 子进程。启动时用握手校验协议版本，连接测试、执行 SQL 和提交数据等请求共享进程。查询结果按消息类型区分列定义、数据批次、完成和错误，并限制单条消息和在途数据的大小。首版采用标准输入输出通信，无需监听本地 HTTP 端口。
- Electron 主进程仅启动随包交付的指定 Go 程序。渲染进程只加载应用自带页面，启用 `contextIsolation` 和 `sandbox`、关闭 `nodeIntegration`，preload 只暴露白名单方法，并通过 CSP 控制可加载资源；主进程校验 IPC 来源与参数。Go 校验业务参数及标签页与连接的对应关系，已保存密码按连接 ID 读取。临时输入的密码通过 IPC 传递，禁止进入进程参数、环境变量或日志。
- 应用退出时终止子进程并清理连接。子进程意外退出时，界面提示会话已断开、保留编辑草稿，并标记执行中写入的结果为待核对。重新启动后由用户主动重连，避免重放写入。

[Electron 进程间通信](https://www.electronjs.org/docs/latest/tutorial/ipc) · [上下文隔离](https://www.electronjs.org/docs/latest/tutorial/context-isolation) · [Electron 安全清单](https://www.electronjs.org/docs/latest/tutorial/security) · [CSP](https://www.electronjs.org/docs/latest/tutorial/security#7-define-a-content-security-policy)

## 3. MySQL 功能实现

### 3.1 连接管理与对象树

- 每份连接配置使用稳定 ID。测试连接通过有限时的 `PingContext` 验证，结束后关闭。对象树和表预览使用该配置的有界 `sql.DB` 连接池，按需读取 `INFORMATION_SCHEMA`。
- 每个 SQL 标签页按需持有绑定到独立连接池的 `sql.Conn`，保持当前数据库、临时表、会话变量和事务。同一标签页串行执行，关闭标签时销毁会话和对应连接池。应用统一限制活动会话总量。
- 连接参数通过驱动配置对象建立。远程 TLS 校验证书链和目标 MySQL 主机名，支持自定义 CA。首版按 TCP 直连规划。目标库若必须经过 SSH，则在第一阶段加入隧道，由 Go 管理 SSH 主机指纹、转发和连接释放，同时保留目标 MySQL 主机名用于 TLS 验证。

[Go database/sql](https://pkg.go.dev/database/sql) · [Go MySQL 驱动 TLS](https://github.com/go-sql-driver/mysql#tls) · [MySQL INFORMATION_SCHEMA](https://dev.mysql.com/doc/refman/8.4/en/information-schema.html)

### 3.2 SQL 工作台

- SQL 工作台支持执行选区、光标所在语句和整个脚本。Go 后端按 MySQL 引号、注释和分隔符识别语句，逐条执行，在首个错误处停止并保留此前结果。首阶段用代表性 MySQL 脚本验证切分和分类，切分失败时指出位置并停止。根据语句类型选择 `QueryContext` 或 `ExecContext`，一条语句只执行一次。表格生成的 SQL 独立使用参数绑定。
- 高风险语句在执行前展示目标连接、数据库和语句。提交和回滚发往标签页自己的会话。验证显式事务和 DDL 隐式提交后的状态能否通过所选驱动和目标 MySQL 版本准确呈现。在无法确认状态时显示未知，避免依据语句文本推断成功。
- 先通过 `Rows.Columns` 和 `ColumnTypes` 读取列信息，再按列位置读取数据，保留空结果的表头和同名列。使用 `Rows.NextResultSet` 遍历多个结果集，用 `RowsAffected` 读取可获取的受影响行数。Go 流式读取并分批发给 Electron 主进程，由主进程转发渲染进程，每个结果集默认最多展示 500 行并设置体积预算。达到上限后提示截断，并在会话时限内消费剩余结果。大整数和定点小数以无损文本传到前端，日期时间保留数据库类型与语义，SQL NULL 和空字符串分别表示。
- 在实现完整界面前，用真实库验证空结果列信息、同名列、混合结果集和受影响行数、MySQL 类型转换，以及显式事务与隐式提交后的状态。对超时或连接断开后状态未知的会话，提示重新连接并核对操作结果。

[MySQL 客户端分隔符](https://dev.mysql.com/doc/refman/8.4/en/mysql-commands.html) · [MySQL 隐式提交](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html) · [Go 查询结果接口](https://pkg.go.dev/database/sql#Rows) · [Go 执行结果接口](https://pkg.go.dev/database/sql#Result)

### 3.3 表格浏览与写入

- Go 后端执行筛选、排序和分页，默认每页 100 行。有可靠唯一键时用完整键补足排序。筛选和写入的值通过 `database/sql` 参数绑定，表名和列名依据元数据校验并引用。
- 根据表结构和存储引擎判断记录能否编辑，以 InnoDB 验证首版写入。修改和删除使用原始主键或完整且能唯一定位的键。提交批次使用独立连接和事务，锁定目标行并核对原始记录。遇到并发冲突或写入失败时回滚批次并保留草稿。
- 提交前展示目标表、操作类型和变更行数。事务提交期间断线且结果无法确认时，标记该批次为待核对。SQL NULL、空字符串和数据库默认值在编辑草稿中分别表示。

[Go 参数绑定](https://go.dev/doc/database/sql-injection) · [MySQL InnoDB 锁定读](https://dev.mysql.com/doc/refman/8.4/en/innodb-locking-reads.html)

### 3.4 建库与表设计

- 使用 `INFORMATION_SCHEMA` 和 `SHOW CREATE TABLE` 读取表的现有字段、索引和约束。Go 后端根据原结构与表单变更生成 DDL。预览与执行使用同一份变更计划，并绑定目标连接和表。
- 执行前重新核对当前结构。发现外部改动时提示重新加载。执行后刷新对象树和结构。多条 DDL 部分成功时记录已执行语句，根据实际结构重新生成后续变更。

[MySQL SHOW CREATE TABLE](https://dev.mysql.com/doc/refman/8.4/show-create-table.html) · [MySQL 原子 DDL](https://dev.mysql.com/doc/refman/8.4/en/atomic-ddl.html)

## 4. 本地配置与凭据

- Electron 主进程启动时将 `app.getPath('userData')` 交给 Go。Go 将连接资料和界面设置保存为带版本号的 JSON，串行写入并通过平台支持的文件替换方式更新。系统凭据以应用标识和连接 ID 索引，配置文件、日志和错误信息不得包含密码。
- Go 后端通过 `go-keyring` 访问 Windows 凭据管理器、macOS 钥匙串和 Linux 的 Secret Service。凭据服务不可用时提示「记住密码」失败，仍可手动输入来连接。取消记住密码或删除连接时清理凭据，清理失败时提供重试反馈。

[Electron app.getPath](https://www.electronjs.org/docs/latest/api/app#appgetpathname) · [Go keyring 平台支持](https://github.com/zalando/go-keyring)

## 5. 三平台打包与验证

| 平台 | 建议产物 | 验证重点 |
| --- | --- | --- |
| Windows | NSIS 安装包 `.exe` | 安装与卸载、安装目录权限、凭据管理器、代码签名。对外发布准备代码签名 |
| macOS | `.dmg` | 应用签名与公证、钥匙串、Command 快捷键。对外直发准备 Developer ID 签名与 Apple 公证 |
| Linux | Debian/Ubuntu 系以 `.deb` 为候选，按发行版范围决定是否补充 AppImage | Electron 运行依赖、目标桌面环境、Secret Service 可用与不可用两种路径 |

各平台的构建任务先按目标 `GOOS` 和 `GOARCH` 编译 Go 程序，再通过 electron-builder 的 `extraResources` 将 Sidecar 纳入安装包，按 `win32-x64`、`darwin-arm64` 等目标生成对应产物。macOS 签名与公证验收覆盖内嵌 Go 程序。最低系统版本、处理器架构、Linux 发行版和 MySQL 兼容版本在首轮验证时确定。用支持范围内最旧的 Electron 运行时和操作系统测试 Tailwind 样式、CodeMirror 输入和数据网格。 [electron-builder 多平台构建](https://www.electron.build/multi-platform-build) · [electron-builder 代码签名](https://www.electron.build/code-signing) · [Electron 应用分发](https://www.electronjs.org/docs/latest/tutorial/application-distribution) · [Tailwind CSS 兼容范围](https://tailwindcss.com/docs/compatibility)

| 验证层级 | 重点场景 |
| --- | --- |
| 单元测试 | SQL 语句边界、高风险语句分类、字段类型转换、DDL 生成和配置迁移 |
| 进程通信测试 | 启动握手、消息边界、并行请求分发、查询结果分批传输、异常退出和应用关闭后的进程清理 |
| MySQL 集成测试 | 本机与远程 TLS、证书链与主机名校验失败、只读账号、空结果列信息、同名列、多结果集、DDL 隐式提交、事务断线、复合键并发修改 |
| 安装包验收 | 三平台安装、启动、密码保存和清除、重启复用，以及需求文档中的四项 P0 功能 |

## 6. 落地顺序

1. 搭起 Electron 窗口与 Go Sidecar，完成 IPC、连接测试、保存、TLS 和对象树。并行验证 Go 驱动的结果集与事务行为，并打出三平台测试包验证渲染进程、进程启动和系统凭据。
2. 接入 CodeMirror，实现 SQL 标签页、独立会话、脚本执行、结果区和事务。
3. 接入数据表格，实现分页、筛选、编辑草稿、并发检查和事务提交。
4. 完成建库和表设计，回归验证四项 P0 能力并制作首版发布包。

后续接入独立 SSH 终端和 HTTP/cURL 时，复用窗口、标签页和凭据管理，各模块单独管理协议连接和任务状态。
