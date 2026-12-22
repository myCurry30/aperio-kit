# 光圈儿工具箱 · 数据中心服务器（Photon Server v0.2.0）

参考 NextTodo 的思路：把待办、便签、分组、改动记录集中存到一台服务器上的 SQLite，
让桌面工具箱（以及可选的 Agent）通过 HTTP / MCP 读写，多端共享并支持撤销。

- 运行时：Python 3.10+（本机 3.14 已验证），依赖 FastAPI + uvicorn + requests + cryptography
- 数据：`server/data/photon.db`（SQLite，WAL 模式）+ `server/data/secret.key`（AI API Key 加密密钥）
- 地址：默认 `http://127.0.0.1:8790`

## 1. 本地启动

```powershell
cd photon-toolbox\server
pip install -r requirements.txt     # 首次
.\run_server.bat                     # 或：
python -X utf8 -m uvicorn app.main:app --host 127.0.0.1 --port 8790
```

启动后在工具箱「设置 → 数据中心」填写 `http://127.0.0.1:8790`，先「注册新账号」再「连接并登录」。
登录后待办、便签即保存到服务器；本机已有数据可用「迁移本机数据到服务器」一键上传。

环境变量：

| 变量 | 说明 | 默认 |
|---|---|---|
| `PHOTON_DATA_DIR` | 数据目录 | `server/data` |
| `PHOTON_DB_PATH` | SQLite 文件路径（优先于 PHOTON_DATA_DIR） | `<数据目录>/photon.db` |
| `PHOTON_HOST` / `PHOTON_PORT` | `run_server.bat` 的监听地址与端口 | `127.0.0.1` / `8790` |

## 2. 局域网 / 远程部署

- 局域网：`run_server.bat` 前设置 `set PHOTON_HOST=0.0.0.0`，在 Windows 防火墙放行入站 TCP 8790，工具箱中填写 `http://<服务器IP>:8790`。
- 公网：**必须**放在 HTTPS 反向代理之后（Nginx / Caddy / Cloudflare Tunnel 等），代理到 `http://127.0.0.1:8790`。本服务自身只做令牌校验，不加密传输。
- 备份：定期复制 `data/photon.db`（以及 `-wal`、`-shm`）和 `data/secret.key`；两者一起备份才能解密 AI Key。丢失 `secret.key` 只需重新填写 AI 配置的 API Key。
- 不要暴露调试接口：本服务已限制 `/api/tokens`、`/api/ai/configs`、`/api/ai/test`、`/api/ai/jobs/*/apply` 只能由登录会话（scope=session）访问。

## 3. 账号与令牌

- 用户名 2–32 字符，密码至少 6 位；密码用 PBKDF2-HMAC-SHA256（20 万次迭代、随机盐）存储。
- 登录返回会话令牌（`scope=session`），保存在桌面端本机 localStorage。
- 在「设置 → Agent 接入」可为 Agent 创建只读（`read`）或读写（`write`）令牌；明文只在创建时显示一次，库中只存 SHA-256。
- 支持多个用户，每个用户的数据（任务、便签、分组、变更、AI 配置与任务）互相隔离。

## 4. Agent 接入

### 4.1 MCP（Streamable HTTP）

- 地址：`<服务器>/mcp`（仅 POST；GET 返回 405，不提供 SSE 推送）
- 认证：`Authorization: Bearer <令牌>`
- 支持方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`
- 工具箱「设置 → Agent 接入」创建令牌后会自动生成可直接粘贴的 MCP 配置 JSON。

### 4.2 HTTP 工具接口

- `GET  /api/v1/tools` → `{ "tools": [{ name, description, inputSchema }] }`（只读令牌只看到读工具）
- `POST /api/v1/tools/{name}`，请求体 `{ "arguments": {...} }` → `{ "ok": true, "text": "...", "data": {...} }`

示例：

```bash
curl -s -X POST http://127.0.0.1:8790/api/v1/tools/add_task \
  -H "Authorization: Bearer <令牌>" -H "Content-Type: application/json" \
  -d '{"arguments":{"title":"写周报","due":"2026-12-25"}}'
```

工具列表：`list_tasks`、`get_task`、`add_task`、`edit_task`、`done_task`、`reopen_task`、`delete_task`、
`list_folders`、`add_folder`、`list_notes`、`get_note`、`add_note`、`edit_note`、`delete_note`、`undo`。

- 只读令牌只能调用 `list_tasks / get_task / list_folders / list_notes / get_note`。
- Agent 的写入记为 `actor=agent`，全部进入变更记录，可在工具箱「总览 → 最近变更」或 `undo` 工具撤销。

## 5. 主要 REST 接口

| 方法与路径 | 说明 |
|---|---|
| `GET /api/health` | `{status, app:"photon-server", version, time}` |
| `POST /api/auth/register` | `{username,password}` 注册 |
| `POST /api/auth/login` | 返回 `{token, user}` |
| `POST /api/auth/logout` | 注销当前会话 |
| `GET /api/snapshot` | 一次取回 `user/tasks/notes/folders/changes/seq`（桌面端每 5 秒轮询） |
| `POST/PATCH/DELETE /api/tasks...` | 任务增改删；`POST /api/tasks/{id}/done`、`/reopen` |
| `POST/DELETE /api/folders...` | 分组；删除分组时把其下任务移出分组（可撤销） |
| `POST/PATCH/DELETE /api/notes...` | 便签；连续编辑同一便签会合并为一条未撤销的变更 |
| `GET /api/changes`、`POST /api/undo/{seq}` | 变更记录与撤销（待办/便签/分组/AI 应用等） |
| `GET/POST/DELETE /api/tokens...` | 令牌管理（仅登录会话） |
| `GET/PUT /api/ai/configs`、`POST /api/ai/test` | AI 模型配置（Key 用 Fernet 加密落库，回显只给掩码） |
| `POST/GET/DELETE /api/ai/jobs...`、`.../retry`、`.../apply` | AI 整理任务：排队 → 运行 → 建议待确认 → 应用生成待办 |
| `GET /api/ai/usage?days=&kind=` | 调用记录与 token 用量统计 |

## 6. AI 整理说明

- 服务商预设：DeepSeek、通义千问、OpenAI、自定义（均使用 OpenAI 兼容接口）。
- 接口格式：`chat`（`/chat/completions`，兼容 `reasoning_effort` 思考程度）或 `responses`（`/responses`）。
- 整理任务在后台线程中调用模型，桌面端轮询任务状态；模型输出要求为 JSON 数组，服务端会剥离 Markdown 代码围栏并容错解析为 `suggestions: [{index,title,description,due,after}]`。
- 应用建议时只创建用户勾选的条目，按 `after` 依赖做拓扑排序并写入任务依赖；同一任务只能应用一次，应用后可整体撤销。
- 失败（无配置、Key 错误、超时、解析失败）都会在任务上记录中文原因并计入调用记录。

## 7. 测试

```powershell
cd photon-toolbox\server
python -m unittest discover -s tests -v
```

测试使用独立的 `server/tests/_tmp/` 数据库和本地 Mock 模型服务，不会影响真实数据。
