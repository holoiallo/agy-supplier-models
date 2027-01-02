# 供应商模型直连

> **Community companion extension for [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)** — reuses Powertools' custom provider settings (`ai-providers.json`) to expose third-party supplier models inside Antigravity's native model selector, with hybrid multi-model blind review and tool-use subagents. Listed in the upstream README's community extensions section. Independently maintained by [@holoiallo](https://github.com/holoiallo); not an official agy-powertools or Antigravity project.
>
> **社区伴生扩展**：为 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) 而作，复用其自定义供应商配置（`ai-providers.json`），把第三方供应商模型直连进 Antigravity 原生模型选择列表，支持多模型盲评与子 Agent 工具循环。已被上游 README「社区伴生扩展」收录。本仓库由 [@holoiallo](https://github.com/holoiallo) 独立维护，非 agy-powertools 或 Antigravity 官方项目。MIT licensed.

## Maintenance / 维护

Maintained independently by [@holoiallo](https://github.com/holoiallo), with compatibility updates following agy-powertools and Antigravity changes. Feedback is welcome via [Issues](https://github.com/holoiallo/agy-supplier-models/issues); please include your Antigravity and Powertools versions and reproduction steps. The project has published 5 releases so far, with contributions from external contributors.

由 [@holoiallo](https://github.com/holoiallo) 独立维护，跟随 agy-powertools 与 Antigravity 更新做兼容。欢迎通过 [Issues](https://github.com/holoiallo/agy-supplier-models/issues) 反馈，请附 Antigravity 与 Powertools 版本及复现步骤。本项目已发布 5 个 release，并有外部贡献者参与。

## License

MIT — see [LICENSE](LICENSE).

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

## 聊天框直连使用（零消耗原生 Gemini 额度）

1. 用带远程调试端口的方式启动 Antigravity（安装 Powertools 后桌面会生成「Antigravity (代理)」快捷方式；未安装 Powertools 时可给 Antigravity 快捷方式添加 `--remote-debugging-port=9222` 启动参数）。首次启动后 sidecar 可能延迟一至两分钟拉起；右侧「供应商模型控制台」显示模型数后即已就绪。
2. 打开任意会话或「新会话首页」，点击输入框下方的模型选择器。
3. 在列表底部「供应商模型」分组可直接点选任意外接模型；选中后自动跨新会话记住当前外接模型，并支持切换 **「直连工具」**（`关闭` / `联网+只读` [默认] / `联网+读写`）与按实际模型动态显示的 **「推理强度」**（优先读取 `modelMeta[model].reasoningEfforts` 或按模型族自动推断，支持 `关闭 / 极低 / 低 / 中 / 高 / 极高 / 最高`，无思考模型自动隐藏调节控件）：
   - 开启直连工具后，聊天框直接选中第三方模型也可自主调用 `web_search` / `web_fetch`（支持 Bing → DuckDuckGo → Wikipedia 自动回退）及按权限读写工作区文件与执行命令；遇到不支持 `tools` 的极简网关会自动回退纯文本流式对话。
4. 直选第三方模型时由供应商执行，输入、工具活动和回答交给 Antigravity 原生会话展示。需启用提供原生绑定的 Powertools；宿主不兼容或正在执行时拒绝发送，不切回自绘。生成中可用输入框停止按钮或 Esc。
5. 第三方记录保存在本机插件历史，不写入官方轨迹。旧版记录按原生消息边界在内存中定位；长会话分批展示，向上加载历史时显示更早的记录。位置无法确认时不强行追加到末尾。切回官方模型发送新问题时，会随请求附带同一会话最近的供应商问答和工具状态（最多 12000 字符，不含推理轨迹、附件或工具参数）；官方模型会消耗相应额度。请仅在允许两个供应商处理相关内容时混用。原生分支、回退和跨设备同步不包含本地记录。
6. 如果当前停留在「新会话首页」，插件会自动继承所选项目并创建真实会话、同步侧栏标题，且保持所选外接模型不会跳回原生模型。

## 常见问题（FAQ）

- **为什么启用了混合开关后，对话还是消耗 Gemini 额度？**
  - 「多模型并发盲评混合第三方」与「蜂群模式混合启用第三方」是给**原生主力模型**使用的协作 Hook，会让原生模型通过 MCP 调度第三方模型帮忙复核或分工，因此主对话本身仍走原生额度。
  - 若想**完全使用第三方模型且不花原生额度**，请直接打开输入框左下角模型选择器，点选底部分组里的第三方模型（按钮出现绿点标记即已切入直连模式）。
- **是否支持 Swarm 与 Orchestrator？**
  - **Swarm（蜂群）**：已原生支持。打开「蜂群模式混合启用第三方」后，`/swarm` 与多智能体会把子任务自动混合委派给 `supplier_agent_run` / `supplier_parallel`（支持在 `mix-settings.json` 中通过 `swarmPreferred` / `blindReviewPreferred` / `excludeFromAutoMix` 预设优先级）。
  - **Orchestrator**：Antigravity 原生 Orchestrator 由服务端托管编排，插件暂不能直接替换其内部模型槽位；建议开启双混合开关协作，或在聊天框直选外接模型并启用「联网+读写」直连工具循环。

## 多语言（简体中文 / English / Tiếng Việt）

插件列表和侧边栏入口显示 **Supplier Models**，两个内置技能也使用英文说明。[插件清单](https://antigravity.google/schemas/v1/plugin.json)的名称和描述字段只接受单个字符串。聊天选择器和控制台界面支持 `zh-CN`、`en`、`vi`。

界面优先使用本插件的 `locale`，其次读取 `agy-powertools/settings.json` 的 `language`，再尝试页面保存的语言和浏览器语言，最后回退到简体中文。可在 `~/.gemini/antigravity/plugin_data/agy-supplier-models/config.json` 中固定语言，例如

```json
{
  "locale": "en"
}
```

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

### 超时与长任务

- `supplier_ask` 和 `supplier_parallel` 的每个模型默认有 150 秒，自动降级共用这段时间。控制台「交叉复核超时（秒）」可设 5–300 秒，对应 `mix-settings.json` 中的 `callTimeoutMs`（毫秒）。单次请求的 `timeoutMs` 优先。同步调用仍受宿主时限约束，建议不超过 150 秒。并发盲评可用 `quorum` 提前返回。
- `supplier_agent_run` 和 `supplier_agent_continue` 默认超时 150 秒。预计超过两分钟时，用 `supplier_agent_start` 启动后台任务（默认 300 秒，流式空闲时间最多 165 秒）。每次 `supplier_agent_wait` 默认等待 150 秒，收到 `stillRunningIds` 后继续等待这些会话即可，无需重新启动任务。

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

可在插件自己的 `config.json` 中添加 `"locale": "en"`、`"locale": "vi"` 或 `"locale": "zh-CN"`，在下次启动 sidecar 时生效。未配置或不支持的值会跟随界面语言；不支持的界面语言回退到简体中文。搜索市场、网页请求的语言偏好和维基百科回退站点会跟随当前语言，搜索引擎仍可能返回其他语言的内容。

在 `sidecars/supplier_models` 目录执行自动化测试：

```bash
npm test
```
