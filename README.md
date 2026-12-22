# Aperio · aperio-kit v0.2.0

轻量个人桌面小工具箱（Windows，macOS 风格）：**Rust + Tauri 2** 外壳 + 原生 HTML/CSS/JS 前端，
不捆绑 Chromium（使用系统 WebView2），exe 约 4MB（release）。

## 功能

| 模块 | 说明 |
|---|---|
| 主窗 | macOS 风自绘标题栏（红黄绿交通灯）、毛玻璃（Win10 Acrylic / Win11 Mica / macOS Vibrancy）、侧栏导航 + 卡片网格总览 + 最近变更 |
| 桌面悬浮按钮 / 工具坞 | 桌面右侧悬浮圆形按钮；悬停或点击只展开功能图标列，悬停图标显示说明卡，点击工具唤起主窗并跳转；拖动换边、松手吸附最近一侧 |
| 系统托盘 | 左键切换主窗显隐；右键菜单：打开主窗 / 显示悬浮按钮 / 退出 |
| 全局热键 | `Ctrl+Alt+Space` 呼出 / 隐藏主窗（可在设置页录制修改） |
| 单实例 | 再次启动只唤起已有主窗 |
| 光圈儿聊天记录 | 原生重制工作台：今天时间线、聊天记录搜索、每日总结（生成/编辑/飞书推送）、工作台设置（模型/飞书/OAuth），调用本机 `lanxin-gui` 后端（`http://127.0.0.1:8765`） |
| 待办 | 任务清单、文件夹/前置依赖、勾选完成，支持服务器多端同步与变更撤销 |
| AI 整理 | 待办页把一段随手文字交给服务器端 AI，生成可勾选/修改的待办建议，确认后写入待办（需连接服务器并配置模型） |
| 便签 | 随手记、输入即自动保存、同步到服务器 |
| 文本工具 | JSON 格式化/压缩、Unix 时间戳与日期互转、UTF-8 Base64 编解码 |
| 番茄钟 | 25 分钟专注计时 |
| 设置 | 全局快捷键录制、悬浮球开关/边缘、数据中心（注册/登录/迁移/部署说明）、Agent 令牌与 MCP/HTTP 接入、AI 模型配置与用量 |

## 目录结构

```
aperio-kit/
├── src-tauri/                 # Rust 外壳（Tauri 2）
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   ├── capabilities/default.json
│   ├── icons/
│   └── src/{main.rs, lib.rs}
├── web/                       # 原生前端（无构建、无 CDN、无外网）
│   ├── index.html             # 主窗（总览 / 聊天记录 / 待办 / 便签 / 文本 / 番茄钟 / 设置）
│   ├── dock.html              # 悬浮按钮 / 工具坞窗口
│   ├── style.css              # macOS 风设计系统
│   ├── app.js                 # 主窗逻辑 + 各工具 + 设置页
│   ├── lanxin.js              # 光圈儿聊天记录工作台（重制）
│   ├── ai.js                  # AI 整理 / 模型配置 / 用量
│   ├── data.js                # 本机 localStorage 与服务器 API 统一数据层
│   ├── dock.js                # 工具坞逻辑
│   ├── icons.js               # 共享 SVG 图标集
│   └── store.js               # 本地存储封装
├── server/                    # Aperio Server 数据中心（Python FastAPI + SQLite，MCP/HTTP 工具接口）
│   ├── app/{main.py, models.py, ai.py, mcp.py, tools.py, ...}
│   ├── tests/test_server.py
│   ├── requirements.txt
│   ├── run_server.bat
│   └── README.md
├── build.bat                  # 一键构建 release exe
├── 启动工具箱.bat             # 启动已构建的 exe
└── README.md
```

## 依赖与构建

- Rust 工具链（本机安装在 `..\.toolchains`，或自行安装 rustup）
- MSVC Build Tools（`C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools`）
- WebView2 Runtime（Windows 10/11 已自带）
- 数据中心可选：Python 3.10+（FastAPI / uvicorn / requests / cryptography，详见 `server/README.md`）

```cmd
cd aperio-kit
build.bat                    # 等价于在 src-tauri 下 cargo build --release
```

或在 PowerShell 中手动设置工具链环境：

```powershell
$root = 'D:\LJC\文档\AI Design\.toolchains'
$env:RUSTUP_HOME = "$root\rustup"
$env:CARGO_HOME = "$root\cargo"
$env:PATH = "$root\cargo\bin;$env:PATH"

cd aperio-kit\src-tauri
cargo build --release        # 产物：target\release\aperio-kit.exe
```

> CRATE 源已配置为 rsproxy 镜像（`aperio-kit/.cargo/config.toml`）。

> 若工作区目录带 Windows 低完整性标签（Low Mandatory Level），`build.bat` 构建出的 exe 会继承该标签，进程以低完整性运行时无法注册系统托盘图标（关闭/最小化后看似“消失”）。`build.bat` 与 `启动工具箱.bat` 会在构建/启动前用 `icacls ... /setintegritylevel Medium` 修正 exe 标签；手动 `cargo build --release` 后也需执行一次该命令。

## 运行

双击 `target\release\aperio-kit.exe`（或 `启动工具箱.bat`）。

- **本机模式**：无需任何服务，待办/便签保存在本机 WebView localStorage。
- **服务器模式**：先启动数据中心（`server\run_server.bat`，默认 `http://127.0.0.1:8790`），在「设置 → 数据中心」注册并登录；待办/便签/变更/AI 配置存到服务器 SQLite，可多端同步、可撤销，Agent 可通过 MCP（`/mcp`）或 HTTP 工具接口读写。详见 `server/README.md`。
- **聊天记录**：能自动检测并启动本机「光圈儿工作台」后端（`python -X utf8 -m lanxin_gui --no-open --port 8765`），数据目录 `lanxin-chat-reader/config`、`out` 不变。

### 环境变量

| 变量 | 说明 |
|---|---|
| `APERIO_DATA_DIR` | WebView2 数据目录（默认 `%LOCALAPPDATA%\Aperio\webview2`，失败回退 exe 同目录 `aperio-data\webview2`） |
| `APERIO_SETTINGS_DIR` | 工具箱设置文件（快捷键等）所在目录 |
| `APERIO_LANXIN_DIR` | `lanxin-chat-reader` 项目目录（默认自动向上查找） |

## 设计语言（macOS 风）

- 系统字体栈（SF Pro → Segoe UI Variable → Microsoft YaHei UI），圆角 8/12/16px
- 标题栏红黄绿交通灯（关闭 = 隐藏到托盘 / 最小化 = 隐藏到托盘 / 最大化）
- 侧栏半透明折叠、蓝色选中态（`#0a84ff`）
- 毛玻璃：窗口 Acrylic、工具坞 `backdrop-filter: blur(28px)`
- 悬浮按钮：渐变蓝色圆球 + 光圈图形 + 呼吸光圈动画；展开态为贴边磨砂竖排图标列 + 悬停说明卡
