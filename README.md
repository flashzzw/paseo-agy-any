# Paseo agy-any

`agy-any` 是一个 Paseo 服务端 provider 插件：它启动 Antigravity CLI（`agy`）的 ACP 模式，并由本地网关把 Gemini 请求转发到 AnyRouter。上游请求始终使用非流式 `generateContent`；网关在等待上游期间维持 AGY 可见的本地 SSE 心跳，避免约一分钟的响应头超时。

支持的模型：

| 模型 ID | 显示名 | 思考档位 |
| --- | --- | --- |
| `gemini-4-neon` | Gemini 4 Neon | low / medium / high / xhigh |
| `gemini-4-carbon` | Gemini 4 Carbon | low / medium / high |

## 从 Git 安装

```bash
paseo plugin add git:flashzzw/paseo-agy-any
```

Paseo 会拉取仓库、校验清单并提示信任插件。插件 ID 为 `agy-any`，provider ID 同为 `agy-any`；需要固定版本时可使用 `git:flashzzw/paseo-agy-any#<tag-or-commit>`。

安装后可检查状态：

```bash
paseo plugin ls agy-any --json
```

## 前置条件

- Paseo `>=0.18.1`（在 `0.18.2` 上验证）。
- Antigravity CLI，能够运行 `agy acp`。
- Python 3（网关只使用标准库）。
- 一个可用的 AnyRouter API key。

插件没有生产 npm 运行时依赖，因此安装过程不需要 `build` 步骤；`@getpaseo/plugin` 等只在开发时用于类型检查。

## 配置

插件当前使用 `index.server.ts` 中的默认路径，不做额外配置文件解析：

| 项目 | Linux | Windows |
| --- | --- | --- |
| Python | `/usr/bin/python3` | `C:\ProgramData\miniconda3\python.exe` |
| AGY 可执行文件 | `~/.local/bin/agy` | `%LOCALAPPDATA%\agy\bin\agy.exe` |
| API key 文件 | `~/.config/paseo/agy-anyrouter.key` | `%LOCALAPPDATA%\Paseo\agy-any\anyrouter.key` |
| 运行时与 AGY profile | `~/.local/share/paseo/agy-any` | `%LOCALAPPDATA%\Paseo\agy-any` |

API key 文件应只包含一行 AnyRouter key。网关会读取该文件，并在本地校验后用于上游请求；key 不会写入插件源码、日志或对话内容。建议将文件权限限制为仅当前用户可读。

如果上述路径与你的环境不一致，请修改 `index.server.ts` 中的启动路径后重新安装或 reload 插件。

## 使用

安装并启用后，在 Paseo 中新建会话并选择 `agy·any` provider。会话内可以选择模型和思考档位。provider 默认启用 full-access 自动批准模式，以便代理直接执行工具；如不需要，请在会话或插件设置中调整。

行为要点：

- 上游只收到 `generateContent`；客户端侧的 `streamGenerateContent` 由网关转换为非流式上游请求，再以一次完整结果返回。
- 本地请求校验失败时保留 HTTP 错误码；响应头提交后发生的上游错误以 AGY 兼容的流内 JSON 错误返回。
- 连接建立预算为 10 秒，单次生成总预算为 1800 秒；取消、客户端断开或插件关闭会终止上游连接。
- stderr 只记录请求关联 ID、模型、阶段、状态和耗时，不记录密钥、提示词或响应正文。

## 开发与检查

```bash
git clone https://github.com/flashzzw/paseo-agy-any.git
cd paseo-agy-any
npm ci
npm run check:generated
npm run typecheck
python3 -I -m unittest discover -s tests -v
```

`server/gateway.py` 是网关的唯一源码；`server/gateway-source.ts` 是由它生成的提交产物，供 Paseo 服务端 bundle 使用。修改 Python 后运行 `npm run sync:gateway`，不要直接编辑生成文件。`npm run typecheck` 会先自动同步生成文件。

目录结构：

| 路径 | 用途 |
| --- | --- |
| `paseo-plugin.json` | 插件清单（ID、名称、描述、Paseo 版本要求） |
| `index.server.ts` | ACP provider 注册、启动命令、模型目录缓存键 |
| `server/gateway.py` | 非流式上游请求、本地 SSE 适配、签名兼容、思考档位和进程清理 |
| `server/sync-gateway.mjs` | 生成并校验 `gateway-source.ts` |
| `server/gateway-source.ts` | 由 `gateway.py` 生成的嵌入资源 |
| `tests/test_gateway.py` | 网关错误与状态码回归测试 |

## 兼容性与限制

- 插件在 Paseo `0.18.2`、AGY `1.5.22` 上验证；AGY 升级后应重新确认流内错误格式和心跳行为。
- 上游服务的可用性、配额和计费由 AnyRouter 决定；本项目与其没有隶属关系。
- Windows 分支沿用上述固定路径；其他安装布局需要修改源码。

## 许可

本项目以 MIT 许可证发布，详见 [LICENSE](LICENSE)。代码为本项目原创实现；运行时仅依赖 Python 标准库和 Paseo 提供的插件 SDK，开发依赖保留其各自的上游许可证。