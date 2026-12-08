# agy-any 功能与边界重规划

日期：2026-12-08。状态：用户已授权实施，核心改动与本地验证已完成；真实环境端到端验收尚未完成，详见第 9 节。不替代已接受的 ADR-0001 / ADR-0002。下文保留规划时的依据与建议措辞，实施状态以第 9 节为准。

## 1. 规划依据与当前基线

本方案从用户原话、会话后续修正和当前源码交叉核对，区分既有决定、当前实现与新增建议。

| 证据 | 可以确定的结论 | 不应据此推断的事情 |
| --- | --- | --- |
| 会话 `acafd76e-00e6-4859-a766-acf52557eecc`，用户消息 item 78 | agy-any 直连 AnyRouter 并使用非流请求；model-sync 感知外部 Agent 配置变化并更新 Paseo；agy-magpie 适配 AGY 与 Magpie，非流转换在 Magpie 侧 | 三者需要合并，或全部模型配置都应迁往 model-sync |
| 同一会话，item 98 / 124 | 用户质疑模型获取、实时计算和刷新是否必要；最后的建议已区分启动所需本地目录、可选联网探测和后台调度 | 更早建议中的“启动时必须远程算交集”已经得到用户确认；最后列出的 A/B 方案已被用户选定 |
| 会话 `3f68c4df-9f65-4c2e-815b-b7d458af6777` | 用户授权先实现 model-sync 双策略，随后提交、推送和提交市场更新；会话报告完成 v0.5.0 | agy-any 已完成联调，或当前 daemon 一定运行该版本 |
| 本仓库 `5845be2` / v0.2.0 | 已有独立 provider、Node Unary Gateway、本地模型配置、ACP 目录发现、密钥与诊断；规划开始时工作区干净 | 需要重新实现网关、添加 Python launcher 或另建目录服务 |
| 邻仓 model-sync `22b3054` / v0.5.0 | 已实现 `file-sync` / `discovery-refresh` / `inspect-only`；agy-any 默认属于动态刷新；默认自动刷新开关关闭 | 已自动订阅 agy-any 的 settings 变更，或安装后就自动刷新 |
| 邻仓 agy-magpie 当前未提交工作区 | 已在改为 Node 适配器、本地目录启动、删除 CatalogWatcher；仍有接管/恢复时单次刷新 | 这些改动已经提交、发布、安装或完成验收 |

原始历史仅作为本次调查资料保存在临时目录，不将完整会话、私人配置或凭据复制进仓库。邻仓未提交改动不属于本次修改范围。

## 2. 一句话定位与完成条件

**agy-any 是让 Paseo 中的 Antigravity CLI 通过本地 Unary Gateway，直接使用 AnyRouter 的 Gemini 非流接口的独立运行时 provider。**

它应独立完成“配置连接 → 选择模型与思考档位 → 发起会话 → 等待完整响应 → 正确完成或失败”的路径。model-sync 是可选的目录管理配套插件。

用户可观察的完成条件：

- 单独安装 agy-any 即可配置和使用，不要求 Magpie 或 model-sync 存在。
- 发给 AnyRouter 的生成请求是非流式；本地 SSE 心跳只表示请求仍在等待，不表示上游正在输出 token。
- 成功、上游失败、超时和取消都在 Paseo 中得到正确结果，不能将失败表现为空白成功。
- 自身模型设置保存后，目录是否更新、何时影响已有会话均可解释、可验证。
- 诊断能定位 CLI、凭据、网络、协议或目录更新问题，不泄漏 API key、代理密码或对话正文。

## 3. 三个插件的职责归属

| 能力或状态 | agy-any | agy-magpie | model-sync |
| --- | --- | --- | --- |
| Provider 身份 | 独立 `agy-any` | 接管/恢复内置 `antigravity` 的启动命令 | 不增加运行时 provider |
| 推理链路 | AGY → 本地 Unary Gateway → AnyRouter | AGY → 本地适配器 → Magpie | 不进入推理链路 |
| 非流转换 | 本插件负责 | Magpie 负责 | 不涉及 |
| 心跳、协议错误、取消、会话适配 | 为 AnyRouter 路径负责 | 为 Magpie 路径负责 | 不涉及 |
| 模型与能力的运行时来源 | 自己的 host settings | 本地 Magpie 模型配置；具体适配由该插件负责 | 文件型读取源文件；动态型读取 provider 发现结果 |
| 源模型清单编辑 | 编辑自己的模型 ID、名称与思考档位 | 不由 agy-any 介入 | 不成为 agy-any 的第二份模型配置源 |
| 跨 provider 展示、Diff、外部文件监听、周期刷新 | 不建立这套功能 | 不建立重复调度器 | 统一负责 |
| 自身配置操作后的单次目录刷新 | 建议作为保存操作的完成步骤 | 接管/恢复后的单次刷新 | 保留手动、批量及后台调度 |
| Paseo provider 配置写入 | 不直接写 `agents.providers.*` | 只负责自身接管契约规定的字段 | 文件同步写模型字段；显式确认后清理静态覆盖；不改 command/env |

这里对“刷新归谁”的精确定义是：**跨 provider 的持续调度属于 model-sync；拥有配置的插件可以完成自身一次操作引起的目录更新。**

这是本方案对 agy-any 的新增建议，与历史中保留 agy-magpie 接管/恢复时单次刷新的原则一致。它不引入定时器、跨插件 RPC 依赖或常驻本地 SDK 连接，也不要求 model-sync 为每个 provider 的私有 settings 编写适配器。

## 4. 核心功能：保留并明确承诺

### 4.1 独立 ACP 运行时

保留 `runAcpProvider({ command })`、独立 Profile、会话 token、权限模式、原生会话持久化/恢复接入和生命周期清理。ACP 进程管理、权限与 timeline 映射继续交给 Paseo shim；本插件只增加实际需要的 AnyRouter 差异处理。

保留 `agy-any` 插件/provider ID、现有设置入口、密钥路径默认值及既有会话标识。阶段性实现不重命名公共标识，也不接管内置 `antigravity.command`。

### 4.2 Unary Gateway

保留进程内 Node 24 TypeScript 网关与零生产 npm 依赖的部署方式，继续实现：

- `streamGenerateContent` → 上游 `generateContent`，等待完整响应后向 AGY 发送结果。
- 本地 SSE keepalive，以及连接/生成超时、代理、NO_PROXY、证书验证和取消传播。
- Thought Signature 双向封装，保证经过 AGY 会话持久化后仍可还原原值。
- ADR-0002 的 Stream Error Frame：已发送 200 SSE 后发生错误，使用 AGY 所需的裸 JSON 错误帧并截断响应，不能任意替换成常规 SSE error event。
- 请求与会话隔离，关闭插件或会话后释放请求、定时器和连接。

不增加透明生成重试、自动路由切换或“失败后换模型继续”。这些会改变一次用户回合的执行语义，需要独立需求和验收。

### 4.3 本地配置与诊断

保留现有“配置 / 诊断”两页，配置按连接、会话行为、模型能力组织；不另建全 provider 目录管理页。

Gateway Key File 继续独立保存凭据。Preflight Check 保持显式执行，检查 CLI、密钥和上游连通性。`/v1beta/models` 在这里是诊断请求，不是自动覆盖本地目录的依据，也不是每次启动的网络前置条件。

保留有界、脱敏的请求轨迹和 session metrics。请求耗时不等于 token streaming 进度；本地诊断不扩展成账号额度、计费或完整会话归档服务。

## 5. 模型目录：一个配置来源，明确三种状态

需要分清：

| 状态 | 含义 | 拥有者 |
| --- | --- | --- |
| 已配置模型 | 用户希望通过本插件使用的模型 ID、标签与思考档位 | agy-any host settings |
| Paseo 可选择目录 | 最近一次 ACP 发现得到的模型、模式与能力快照 | Paseo；由 provider 提供发现结果 |
| 上游实际可调用性 | 当前凭据、路由、网络与模型服务是否允许请求成功 | 实际上游响应或显式测试 |

三者相关，但不等价。本地配置不保证远端服务可用；目录刷新不等于上游模型全量拉取；Preflight 成功也不保证每个模型都能生成。

### 当前事实

- `server/provider.ts:39` 已将本地模型注入 `AGY_LLM_GATEWAY_MODELS`，并通过 ACP transformer 提供名称和思考档位。
- `server/provider.ts:58` 使用 `catalogRefresh: "on_demand"`；`:63` 提供缓存键。这里已有 ACP 目录发现，不应再把“实现动态发现”当成全新功能。
- `server/config-readiness.ts:436` 的缓存键包含模型和默认行为；缓存键是目录解析时使用的标识，不是主动更新事件。
- `client/settings-screen.tsx:451` 保存后调用的 `refresh()` 来自 `client/use-diagnostics.ts:31`，只失效诊断查询，没有显式等待 provider 目录刷新完成。
- model-sync 的 `resolveWatchPaths()` 对 agy-any 没有默认监听路径，也未订阅其 settings；默认自动刷新开关关闭。不能声称两者已实现即时联动。

### 建议的保存流程

1. 保存并校验本插件 settings，保留并发修订冲突保护。
2. 仅当模型/能力或影响目录发现的启动、默认行为设置改变时，确认服务端已应用本次修订，通过当前主机的 Paseo SDK 请求一次 `providers.refresh({ providers: ["agy-any"] })`。
3. 界面分别呈现“设置已保存”与“目录更新成功/失败”。刷新失败保留已保存设置，允许用户单次重试，不能回报完整成功。
4. 只改密钥、网络超时或诊断状态时，不因诊断查询刷新而额外触发目录发现。恢复默认设置遵循相同规则。
5. 若存在静态 `models` 遮蔽，提示来源与处理路径；不自行清空配置。用户可在 Model Sync 中显式清理。

使用本机 SDK 已存在的 `usePaseo()` / provider refresh 能力，避免为一次目录请求新建 WebSocket、导入 Paseo 内部模块或发明 `server.invalidateCatalog()` 一类未确认接口。保存修订、服务端 settings 订阅与刷新之间的顺序必须在实现时验证。

无需 model-sync 也能完成上述流程。安装 model-sync 后，agy-any 使用 `discovery-refresh`；批量刷新、可选周期重试与跨 provider 审计留在那里。首期不硬编码 Paseo 的私有 settings 落盘路径，不新增“模型镜像 JSON + watcher”作为第二套状态。

## 6. 配置生效契约

建议把生效时机作为可测试契约，而非一条含糊的“立即生效”提示。

| 配置 | 建议生效时机 | 已有会话行为 |
| --- | --- | --- |
| AGY 路径、Profile、默认权限模式 | 新建或显式重新打开会话 | 不重启正在执行的会话，不提升其权限 |
| 模型集合、标签与允许思考档位 | 目录刷新后供新选择使用；新建/重新打开会话取新快照 | 已打开会话保留自己的模型能力快照，直到显式重新打开 |
| 全局默认思考档位 | 新会话默认值 | 不覆盖用户已选择的偏好 |
| 会话内模型与思考选择 | 沿现有 ACP 会话契约配置，使用该会话能力快照 | 思考偏好可更新，但本回合已锁定的有效档位保持不变 |
| 上游地址、代理、凭据、超时与心跳 | 下一次 HTTP 请求读取 | 已开始的 HTTP 请求保留启动时设置；不在处理中替换连接参数 |

从配置删除一个模型时，既有会话不被后台目录刷新中断。显式重新打开或恢复时若原模型已不在新目录，应告知用户重新选择，不能静默替换模型或推断全部思考档位都可用。

这部分存在真实实现缺口：`ThinkingPolicy.beginTurn()` 保存了档位，但 `effectiveLevel()` 会使用当前全局能力再次 clamp。纯内存复现中，回合开始为 `xhigh`，只将模型允许档位改成 `low/high`，同回合变为 `high`，违反 README 的回合锁定承诺。

因此优先完善“会话模型能力快照 + 回合有效档位锁定”，无需引入全局模型注册中心。共享解析逻辑只在目录、会话和 Thinking Policy 确有共同不变量时抽取，避免建立纯转发层。

## 7. 范围外与条件性扩展

### 首期明确不做

- 读取或管理 Magpie 配置、路由、MCP 搜索策略，接管其他 provider 的 command/env。
- 后台定时拉取 AnyRouter 模型、监听所有 Agent 文件、自动同步其他 provider 或自动清理静态覆盖。
- 将 provider 改为 `background` 以绕开统一调度，或依赖 model-sync 私有 RPC 才能启动会话。
- 通用 OpenAI/Anthropic 多协议网关、多供应商路由、负载均衡或自动故障切换。
- 合并 agy-any 与 agy-magpie、先抽公共包，再倒推需求。两者存在协议共性，但当前接入方式和发布生命周期不同。
- 复制 Magpie 的 contents 清洗规则。当前 `tests/protocol-codec.test.ts:28` 明确验证请求 contents 保持不变；需要真实失败输入才新增兼容规则。

### 以后有需求再做

| 扩展 | 成立条件 | 边界 |
| --- | --- | --- |
| 显式获取 AnyRouter 模型候选 | 已确认上游接口与数据语义稳定，手填成本确实高 | 用户点选导入本地清单；失败不改现有配置，不自动推断思考档位，不成为启动依赖 |
| 指定模型的真实生成测试 | 用户需要区分目录连通与生成能力 | 独立显式操作，说明会发生成请求；不并入每次 Preflight |
| 更完整的跨平台与多主机诊断 | 能复现平台或主机切换问题 | 仍为本插件诊断，不扩展为系统管理器 |
| 通用目录变更通知 | model-sync 确需自动感知多个插件源变化，且有稳定的公开契约 | 放在通用集成层讨论；首期不直接监听另一个插件的私有文件 |

## 8. 实施顺序与验收

### P0-A：补齐模型保存到目录更新的闭环

主要位置：`client/settings-screen.tsx`、现有 client hooks、`server/provider.ts`、`server/config-readiness.ts`，必要时扩展最小诊断契约。

先交付一个真实路径：修改一个模型 → 保存成功 → 单次刷新 → Paseo 新建会话选择器与 ACP 目录一致。随后覆盖重置、刷新失败、并发修订和静态遮蔽。

验收：不装 model-sync 仍可用；只改目录相关设置才刷新；诊断刷新不触发 provider 刷新；失败不丢设置；不新增定时器，不写 `agents.providers.*`。

### P0-B：稳定会话与回合配置

主要位置：`server/provider.ts`、`server/thinking-policy.ts`、相关 provider / thinking-policy 测试。

先保留上述 `xhigh → high` 的失败复现为回归测试，再实现会话模型能力快照和回合锁定。增加两会话隔离、全局目录删模、模型切换、显式重新打开与恢复时模型缺失的行为测试。

验收：活动回合不因全局设置变化漂移；旧会话与新会话各用正确快照；没有静默切换模型或扩大能力；已有权限、取消与持久化接入不退化。

### P1：收敛本插件的错误与诊断体验

主要位置：`server/gateway.ts`、`server/config-readiness.ts`、`client/connection-check.ts`，沿用现有诊断页面。

- 已确认：`gateway.ts:272` 读取 settings 发生在主 try 之前，HTTP handler 又未处理整个异步调用的 rejection。应以无效设置期间的真实 HTTP 请求先复现，再保证返回可观察错误并正常清理。
- 已确认：自定义路径目前仅 trim。统一 AGY 和密钥文件路径输入规则，支持明确的 `~` 展开或明确拒绝，并验证跨平台行为。
- 待验证：Preflight 状态没有 host key，但客户端 contribution 是否跨主机复用尚未实测。先测主机切换，再决定是否需要修改；不把它当作已经证实的串主机 bug。

验收：错误不造成未处理 rejection 或假成功；诊断不泄漏秘密；配置提示准确说明生效时机；预检和普通会话启动不存在无意的上游依赖。

### P1：配套联调与发布准备

沿 model-sync v0.5.0 的 `discovery-refresh` 路径验证 agy-any，不重新实现双策略。检查已有静态覆盖时只提示，正常刷新不写模型静态覆盖，不改变 command/env。

验收分三组：独立安装 agy-any；同时安装 model-sync；同时使用独立 agy-any 与内置 Antigravity/Magpie 会话。确认目录、凭据和会话互不串用。

实施期间按改动运行现有 `npm run typecheck` 与 `npm test`，新增针对真实行为的回归测试。最后在 Paseo 中核对插件加载、模型选择、非流生成、工具调用、取消、失败和恢复。涉及真实生成、重载已安装插件或对外发布时，按届时授权执行。

暂不规划扩大协议和供应商范围的后续大版本；核心链路与配置一致性通过验收后，再从条件性扩展中按实际需求选择。

## 9. 本次验证与限制

### 规划阶段的基线

规划阶段完成会话消息、当前三仓库相关代码和边界文档核对。纯内存检查复现了既有的思考档位漂移，随后用户授权实施本规划。上述“当前事实”和源码行号记录规划时的基线，实施结果以本节及当前代码为准。

- 复现脚本：`/tmp/opencode/agy-any-replan/thinking-lock-check.mjs`。
- 复现结果：`/tmp/opencode/agy-any-replan/thinking-lock-check.json`；退出码 1，预期保持 `xhigh`，实际得到 `high`。
- 规划阶段只执行文档差异空白与相对引用检查；实施阶段的检查见下文。
- 未核验市场合入或 daemon 安装版本，历史中的发布/测试报告不视为本次验收结果。

本仓库安装的 `@getpaseo/plugin` 与 `@getpaseo/client` 均为 0.18.2；本次读取的全局 Paseo CLI/实现为 0.20.1，与历史会话版本不同。建议使用的设置与刷新接口已核对项目 SDK 类型，但最低支持版本 0.18.2 的完整运行行为仍需实施阶段复测，不能将当前安装包行为直接视为最低版本保证。Context7 未找到匹配的 Paseo 文档，已改用下载的官方文档与安装包交叉核对。

### 2026-12-08 实施结果

- 已实现保存/重置成功后的单次目录刷新、snapshot 回读、失败重试和静态覆盖提示。SDK `config.get()` 返回的可编辑配置投影使用顶层 `providers`，对应 daemon 文件中的 `agents.providers`；读取仅用于检测，不写入。没有添加后台调度器或第二个 SDK 客户端。
- 核对官方 v0.18.2 设置实现：保存先持久化、同步通知订阅，再返回成功。本插件同步应用设置，因此无需新增确认 RPC。刷新 ack 后仍检查 snapshot 的 provider 状态；不能以 ack 代替目录就绪。
- 已实现会话能力深拷贝与回合有效档位锁定。模型切换使用该会话快照，恢复时已删除模型明确失败。未配置模型不会继承全档位。
- 补充了连接复用问题的实际复现：安装的 ACP SDK 在连接中保留 launch 环境，单纯刷新仍得到旧模型。现在按启动和目录配置选择 ACP 连接，活动 session 和未完成 request 分别路由到原连接；旧连接空闲后释放。目录查询、新会话与既有会话的配置不再混用。
- 保留 pending open 到 `session.ready`，覆盖 SDK 已发 `session.opened` 后继续启动失败的清理，防止残留 token 和快照。
- 已通过本地 HTTP 复现并修复无效设置造成未处理 rejection，覆盖未知模型、在途与后续请求配置隔离。保留 ADR-0002 的错误帧和截断规则。
- 统一 AGY/密钥读写清除的 home-relative 路径规则。Windows 路径行为通过 Linux 上注入 `win32` 参数验证，尚未作 Windows 实机验证。
- 核对 v0.18.2 客户端安装注册按 host/plugin 实例化。现有 Preflight store 位于 contribution 内，无需新增跨主机状态映射。
- 增加使用真实 `runAcpProvider` 及本地假 ACP 子进程的生命周期回归，验证发现、打开、同连接目录刷新、删模恢复失败与显式重选恢复。它不代表真实 AGY/AnyRouter 端到端验收。
- 接手前 `npm run typecheck` 与 124 项 Node 测试通过，原始 `xhigh → high` 复现重新运行后保持 `xhigh`。文档相对链接和 `git diff --check` 通过；设置页 Impeccable 机械检查无发现。
- 在独立临时 Paseo 0.20.1 daemon 中编译并加载 client/server bundle，插件状态为 `running`，provider 与 RPC 注册成功；验收后进程和 socket 均已清理。首次隔离启动触发 daemon 默认语音模型下载，已停止并清理下载资源；关闭语音功能后重跑未再下载。此检查没有执行远程生成或 provider 目录刷新。

验证报告位于 `/tmp/opencode/agy-any-implementation/`。真实 AnyRouter 生成、Windows 实机、桌面/紧凑/深色视觉验收以及与 model-sync、agy-magpie 同时运行的端到端联调仍待进行；本次不修改活动 daemon，不提交、推送或发布。

同日接手复核：修正 README 和本文顶部过时的“尚未实施”状态；只读复核发现关闭失败会遗留会话绑定和 Gateway token，新增两项回归并确认先失败。安装的 ACP SDK 会在等待关闭前移除会话，因此连接适配层现将该失败转为带错误的 `session.closed` 通知，并继续转发原 `request.failed`，复用既有凭据与快照清理逻辑。测试验证旧 token 被撤销、旧连接回收，以及同一 session ID 能重新打开；最终只读复核无新增阻断问题。

补修后类型检查、全部 126 项测试、9 个文档相对链接检查与 `git diff --check` 均通过。再次确认此前隔离 daemon 的进程已退出。本轮验证报告位于 `/tmp/opencode/agy-any-handoff/`，其中 `close-before.xml` / `close-after.xml` 保留本次回归先红后绿证据。隔离加载未在此次关闭失败补修后重跑，不将此前加载结果计为新的真实环境验收。只读查询确认活动 daemon 仍使用 Git 安装的 `5845be2`；工作区改动尚未安装、提交或发布。

相关资料：

- [当前 README](../README.md)、[领域术语](../GLOSSARY.md)。
- [ADR-0001：进程内 Unary Gateway](adr/0001-in-process-node-gateway-via-acp-command.md)。
- [ADR-0002：Stream Error Frame](adr/0002-agy-truncated-stream-error-frame.md)。
- 邻仓 `paseo-model-sync/docs/adr/0005-dual-track-catalog-control.md` 与 `server/sources/registry.ts`。
- Paseo 官方 provider 文档：`https://paseo.sh/docs/plugins/providers.md`；settings/SDK 参考：`https://paseo.sh/docs/plugins/reference.md`（读取于 2026-12-08；在线内容不代表 0.18.2 全部可用）。
