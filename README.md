# 供应商模型直连

把 Powertools 中已经配置的自定义供应商模型（WorkBuddy、百度搭子等）直接注入 Antigravity 聊天框的原生模型选择列表，并在模型选择面板与右侧统一控制台内提供**混合协作双开关**、**模型健康探测与冷却自动降级**以及 **MCP 第三方子 Agent 工具循环**。

## 安装

直接克隆本仓库到 Antigravity 插件目录（或下载 [Releases](https://github.com/holoiallo/agy-supplier-models/releases) 压缩包解压至对应目录）：

```powershell
# Windows
$plugins = Join-Path $HOME '.gemini\config\plugins'
git clone https://github.com/holoiallo/agy-supplier-models.git (Join-Path $plugins 'agy-supplier-models')
```

```sh
# macOS / Linux / WSL
git clone https://github.com/holoiallo/agy-supplier-models.git "$HOME/.gemini/config/plugins/agy-supplier-models"
```

然后在 Antigravity 的插件列表中启用 `agy-supplier-models`，并重启客户端。

## 一键混合协作开关（模型选择器 / 控制台）

打开聊天输入框左下角模型选择器或右侧「供应商模型控制台」即可切换两个开关（原生模型状态下按钮右上角绿点提示已开启）：

1. **多模型并发盲评混合第三方**
   - 开启后，主力原生模型遇到复杂方案设计、Code Review、疑难排障或高风险改动时，会自动择机挑选健康且未冷却的第三方模型并发调用 `supplier_parallel` 盲评，再综合去重裁决。
2. **蜂群模式混合启用第三方**
   - 开启后，主力模型在执行 `/swarm`（蜂群）或多智能体并行任务时，会自动将部分调研/审计或独立编码子任务委派给 `supplier_agent_run`（或用 `supplier_parallel` 做阶段验收），与原生 Gemini 工人混合协同。

开关状态持久化保存并通过插件的 `PreInvocation` Hook 自动同步给主力模型，且会自动标注冷却中模型提醒主力模型避开。

## 聊天框直连使用

1. 用桌面上的「Antigravity (代理)」快捷方式重启。首次启动后 sidecar 可能延迟一至两分钟拉起；右侧「供应商模型控制台」显示模型数后即已就绪。
1. 打开任意会话，点击输入框下方的模型选择器。
2. 在列表底部「供应商模型」分组可一键开关两个混合协作开关，也可切换 **「直连工具」**（`关闭` / `联网+只读` [默认] / `联网+读写`）：
   - 开启直连工具后，即便在聊天框直接选中第三方模型，也可自主调用 `web_search` / `web_fetch` 联网检索抓网页，并按权限读写工作区文件与执行命令；遇到不支持 `tools` 的极简网关会自动回退纯文本流式对话。
3. 在「推理强度」选择 `默认 / 低 / 中 / 高 / 最高`，再点选任意模型（同一次打开菜单即可完成设置）。
4. 正常输入并按 Enter（或点发送），消息会直连该供应商，支持 Markdown（标题、表格、分割线、删除线、嵌套引用、代码块语言与单块复制）、流式输出与智能吸底。
5. 生成中可点「停止」中止请求（若后台断连 2.5 秒内自动本地兜底解锁）；完成后可点「复制」「重试」或「删除」，思考过程与代码块均支持一键复制。
6. 如果当前停留在「新会话首页」，插件会自动创建一个真实会话并设置标题，再把供应商回答显示到该会话里。

## 原生模型与第三方模型协作（MCP + 子 Agent 工具循环）

插件内置 `supplier_models` stdio MCP 服务（[mcp_config.json](mcp_config.json)）：

- `supplier_list_models`：列出可用供应商、模型 `ref`、健康度/EWMA 延迟/冷却状态与混合开关状态。
- `supplier_ask`：单轮直答；默认不回传冗长思考正文（仅返 `reasoningChars`，可通过 `includeReasoning: true` 开启），支持 `timeoutMs` 与冷却/503 自动降级 `autoFallback`。
- `supplier_parallel`：多模型并发同题作答；支持 `timeoutMs`、达标早停 `quorum`、自动降级与精简返回。
- `supplier_agent_run` / `supplier_agent_continue` / `supplier_agent_status`：带**多轮工具循环**的第三方子 Agent：
  - 会话自动持久化落盘到 `~/.gemini/antigravity/plugin_data/agy-supplier-models/sessions/`，支持跨重启续接；
  - 支持 MCP `notifications/progress` 实时工具轮次进度推送；
  - 返回 `filesModified` 与紧凑 `fileDiffs` 摘要；
  - 开启 `allowCommands: true` 后会经过 `checkCommandPolicy` 安全闸门、剥离敏感环境变量并写入 `command-audit.jsonl` 审计日志。

## 统一控制台（右侧面板）

右侧「供应商模型控制台」提供：
- 调试端口状态、已注入页面数、最近直连调用与错误详情；
- 实时切换「并发盲评混合」与「蜂群混合第三方」双开关；
- 「全部测速」/ 单模型「测速」/「清除冷却」健康看板；
- 近期第三方子 Agent 会话状态、步数与修改文件概览。

## 模型来源与测试

按以下顺序合并，重复 `provider.id` 后出现的本地配置覆盖共享配置：

- `~/.gemini/antigravity/plugin_data/agy-powertools/ai-providers.json`
- `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json`

可在 `config.json` 中通过可选字段屏蔽共享配置中的冗余供应商或单条模型，而无需修改 Powertools 共享文件：
- `excludeSharedAll`: 设为 `true` 时忽略所有来自 Powertools 的共享供应商；
- `excludeSharedIds`: 字符串数组，按供应商 `id` 屏蔽指定的共享供应商；
- `excludeRefs`: 字符串数组（格式 `providerId::model`），隐藏指定的模型条目（若某供应商下所有模型均被排除，则不展示该分组）。

可在插件自己的 `config.json` 中添加 `"locale": "en"`、`"locale": "vi"` 或 `"locale": "zh-CN"`，在下次启动 sidecar 时生效。未配置或不支持的值会跟随界面语言；不支持的界面语言回退到简体中文。不影响搜索区域、模型提示词或已保存的对话。

在 `sidecars/supplier_models` 目录执行自动化测试：

```bash
npm test
```
