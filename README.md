# Paseo agy·any

`agy·any` 是一个 Paseo provider 插件，在 Paseo 会话中运行 Antigravity CLI（`agy`），并通过 AnyRouter 调用 Gemini 模型。插件 ID 和 provider ID 均为 `agy-any`。

功能范围、与 `paseo-model-sync` / `paseo-agy-magpie` 的职责划分，以及配置生效与验收方案，见[功能与边界重规划](docs/functional-boundaries-plan.md)。核心改动已在当前工作区实现，本地验证结果与待完成的端到端验收见该文档第 9 节。

## 架构

**Unary Gateway** 是运行在 Paseo 插件服务端 Node 24 进程内的本地 TypeScript HTTP 网关。插件通过 `runAcpProvider({ command })` 直接启动 `agy acp`，为会话配置本地网关地址和凭证。网关把 AGY 的 `streamGenerateContent` 转为 AnyRouter 的非流式 `generateContent`，等待上游期间向 AGY 发送本地 SSE 心跳，收到完整结果后再返回给 AGY。

插件已移除 Python 依赖，生产 npm 依赖为零。Paseo 直接加载 TypeScript 源码，安装时无需额外的 `build` 步骤。

## 前置条件与安装

- Paseo `>=0.18.2`（验证版本为 `0.18.2`）。插件使用 `defineSubscription`、`useSubscription` 和 provider 的 `docsUrl`。
- Antigravity CLI（`agy`），能够运行 `agy acp`。未指定可执行文件时，插件先检查平台默认路径，找不到时自动在 Paseo 主机的 `PATH` 中查找。
- 一个可用的 AnyRouter API key。

```bash
paseo plugin add git:flashzzw/paseo-agy-any
```

Paseo 会拉取仓库并提示信任插件。可用 `--ref <tag-or-commit>` 固定版本。安装并配置密钥后，新建会话并选择 `agy·any`，再选择模型、权限模式和思考档位。

## 配置与诊断

在 **Settings → Plugins → agy·any** 中可使用两个原生标签页。

- **配置**显示本机就绪状态，可录入、更换或清除 AnyRouter 密钥，也可设置 AGY 可执行文件、密钥文件路径、默认权限模式和默认思考档位。高级设置支持自定义上游地址、带用户名和密码的 HTTP/HTTPS 代理、连接超时、总生成超时、SSE 心跳间隔和模型目录。代理留空时使用主机的 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY` 设置。连接超时默认 10 秒，总生成超时默认 1800 秒，心跳间隔默认 10 秒。
- **诊断**提供三步 **Preflight Check**，依次检查 Antigravity CLI 是否可用、校验本地 Gateway Key File、访问 AnyRouter 的 `/v1beta/models` 验证上游连通性和认证。密钥校验失败时会跳过上游探测。诊断页还显示进行中请求的实时耗时、最近 20 条脱敏请求轨迹，并支持复制当前生效的路径和地址。

**默认权限模式为 `default`，执行工具前会询问。** 可在配置页切换到 `accept-edits`、`plan` 或 `full-access`。`full-access` 会自动批准所有工具请求。

在 **Command Center** 中，`agy·any：打开设置` 进入配置页，`agy·any：测试连接` 进入诊断页并启动 Preflight Check。

保存或恢复默认设置后，若 AGY 路径、默认权限、默认思考档位或模型清单发生变化，插件会单次刷新自身的 Paseo 目录并回读结果。界面分别显示“设置已保存”和目录更新状态；刷新失败可单独重试，已经保存的设置会保留。只改上游、代理、密钥路径、超时或心跳不触发目录发现。

若 Paseo 的 `agy-any` provider 存在非空静态 `models` 覆盖，界面会提示检查；本插件不清理覆盖，也不写 `agents.providers.*`。跨 provider 的监听、定时或批量刷新由可选的 model-sync 负责。目录刷新不代表远程模型可调用，Preflight 仍需显式执行。

### Gateway Key File 与默认路径

AnyRouter API key 以单行文本独立存储在 Paseo 主机的 **Gateway Key File** 中。插件保存时以 `0o600` 模式写入文件，通用设置文档仅记录密钥文件路径，界面仅回显掩码后的密钥。

| 项目 | Linux | Windows |
| --- | --- | --- |
| AGY 可执行文件 | `~/.local/bin/agy` | `%LOCALAPPDATA%\agy\bin\agy.exe` |
| Gateway Key File | `~/.config/paseo/agy-anyrouter.key` | `%LOCALAPPDATA%\Paseo\agy-any\anyrouter.key` |
| 运行数据目录 | `~/.local/share/paseo/agy-any` | `%LOCALAPPDATA%\Paseo\agy-any` |
| AGY 会话 Profile | `~/.local/share/paseo/agy-any/profile` | `%LOCALAPPDATA%\Paseo\agy-any\profile` |

AGY 和密钥路径支持 `~`、`~/…`；Windows 也支持 `~\…`。`~user` 不会静默展开，需改为完整路径。

### 内置模型

| 模型 ID | 显示名 | 思考档位 |
| --- | --- | --- |
| `gemini-4-neon` | Gemini 4 Neon | `low` / `medium` / `high` / `xhigh` |
| `gemini-4-carbon` | Gemini 4 Carbon | `low` / `medium` / `high` |

## 实时反馈与请求日志

会话启用原生 `session.metrics` 能力时，Paseo 实时显示等待阶段、已用时间和生效的思考档位。回合结束时，插件将汇总指标写入 `session.turn` 事件的 `metrics` 字段（`session.turn.metrics`）。

Unary Gateway 将结构化脱敏的请求日志直接写到插件进程日志，可用 `paseo plugin logs agy-any` 查看请求 ID、模型、阶段、状态和耗时等信息。

## 行为与协议不变量

- **会话配置快照** 在新建或重新打开会话时固定模型集合、标签和允许思考档位。全局编辑或删模不改变已打开会话；恢复时原模型已删除会明确失败，需要重新选择。AGY 路径与默认权限也用于新建或重新打开的会话。连接复用期间，新目录查询和新会话使用更新后的 ACP 连接，旧会话继续使用原连接。
- **Thinking Policy** 在回合开始时冻结有效思考档位，直到回合结束；全局配置和回合内偏好修改均不会改变该值。切换模型时，插件按会话快照中的目标模型能力调整下一回合的生效值，并保留原有偏好。例如，从支持 `xhigh` 的 Neon 切到最高支持 `high` 的 Carbon，再切回 Neon 时会恢复 `xhigh`。未知模型不会获得全部思考能力。
- **网络设置** 在下一次 HTTP 请求读取上游地址、代理、凭据、超时和心跳间隔；在途请求保留开始时的参数。无效配置返回安全错误，修正配置后可继续使用网关。
- **Thought Signature** 支持 `thoughtSignature` 和 `thought_signature` 双向转义。需转义的上游签名通过带版本的 Base64 封装写入 AGY 会话，后续发往上游时还原原值。
- **Stream Error Frame** 保留 AGY 的流内错误契约。HTTP 200 SSE 响应头发出后若发生错误，网关写入裸 JSON 错误帧，省略 `data:` 前缀，然后中止分块响应，省略正常的结束标记 `0\r\n\r\n`。AGY 据此将回合标记为失败。

术语和协议决策详见 [GLOSSARY.md](GLOSSARY.md)、[ADR-0001 进程内 Unary Gateway 与 ACP 启动方式](docs/adr/0001-in-process-node-gateway-via-acp-command.md)和 [ADR-0002 AGY 流内错误帧](docs/adr/0002-agy-truncated-stream-error-frame.md)。

## 开发与验证

在仓库根目录使用 Node 24 安装开发依赖并执行静态检查和测试。

```bash
npm ci
npm run typecheck
npm test
```

从本地目录安装开发副本后，用以下命令重载插件、检查状态和查看日志。

```bash
paseo plugin reload agy-any
paseo plugin ls agy-any --json
paseo plugin logs agy-any
```

| 路径 | 用途 |
| --- | --- |
| `paseo-plugin.json` | 插件清单与 Paseo 最低版本要求 |
| `index.server.ts` | 服务端入口，注册 provider、主机设置、RPC 和诊断订阅，管理网关生命周期 |
| `index.client.tsx` | 客户端入口，注册配置、诊断和 Command Center 命令 |
| `shared/contracts.ts` | 默认值、设置 schema、RPC 与订阅契约 |
| `server/*.ts` | 进程内网关、ACP provider、就绪检查、上游传输、协议编解码、思考策略和请求遥测 |
| `client/*.ts(x)` | 原生设置与诊断页面、模型目录编辑、连接测试状态和诊断订阅 |
| `tests/*.test.ts` | Node 测试，覆盖就绪检查、网关、上游传输、协议编解码和思考策略 |
| `assets/icon.svg` | provider 图标 |
| `GLOSSARY.md` | 领域术语与协议约定 |
| `docs/adr/*.md` | 架构决策与历史方案对比 |

## 许可

本项目以 MIT 许可证发布，详见 [LICENSE](LICENSE)。
