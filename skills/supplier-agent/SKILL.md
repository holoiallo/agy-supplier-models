---
name: supplier-agent
description: 通过 supplier_models MCP 工具让 Gemini 原生模型（主代理、/swarm 蜂群或 run_workflow）与第三方供应商模型协作：支持单模型直答、多模型并行评审，以及带联网搜索/抓取和受控工作区文件/命令工具循环的第三方子 Agent。
---

# 第三方供应商模型与子 Agent 协作指南

当用户在聊天框模型选择器中打开了 **「多模型并发盲评混合第三方」** 或 **「蜂群模式混合启用第三方」** 开关时，系统会在每轮对话前自动注入当前生效的混合策略及可用模型清单；**此时由你（主力模型）全权自主判断何时调度与如何分工，无需反问用户手动指定模型。** 当用户显式点名要求某模型协作时也按本指南执行。

## 一键混合开关的自主调度规则

1. **多模型并发盲评混合第三方（`blindReviewMix` 开启时）**
   - 对复杂架构设计、Code Review、疑难排障、多方案权衡、高风险改动或对比评审任务，**主动**从可用模型中挑选 2–3 个互补第三方模型调用 `supplier_parallel` 并发盲评，再交叉去重并由你做最终裁决。
2. **蜂群模式混合启用第三方（`swarmMix` 开启时）**
   - 在 `/swarm`、多智能体并行或 `run_workflow` 任务中，**主动**采用「Gemini 原生智能体 + 第三方模型」混合编排：
     - 委派给 `supplier_agent_run`（默认开放 `web_search` / `web_fetch` 联网工具 + `list_dir` / `find_files` / `search_files` / `read_file`；`mode: "workspace_write"` 开放 `write_file` / `edit_file` / `delete_file`；按需传 `allowCommands: true` 开放 `run_command`）；
     - 若只需纯联网检索/调研，可不传 `cwd` 直接调用 `supplier_agent_run`。

## 优先级预设与自动调度排除

- 当 `mix-settings.json` 配置了 `blindReviewPreferred` 或 `swarmPreferred` 时，并发盲评与蜂群自动派单优先按预设顺序挑选健康未冷却的模型，遇冷却或故障自动顺延。
- 列入 `excludeFromAutoMix` 的轻量模型仅保留给用户手动点名使用，自动盲评与蜂群调度不得擅自派发。

## 工具清单

| 工具 | 用途 | 适用场景 |
|---|---|---|
| `supplier_list_models` | 列出可用供应商、`ref`、健康状态与混合开关 | 查看当前模型目录、冷却与开关 |
| `supplier_ask` | 单轮直答（无工具） | 让第三方模型给建议、翻译、总结或审查片段 |
| `supplier_parallel` | 多模型并发同题作答 | 方案对比、多模型交叉 Code Review、盲评表决（支持 `quorum` 早停） |
| `supplier_agent_run` | **带联网+文件/命令工具循环的子 Agent** | 联网检索/抓网页 + 读写工作区代码/跑命令验证（默认 20 轮 / 300 秒） |
| `supplier_agent_continue` | 续接已有子 Agent 会话 | 基于 `sessionId` 追问或要求子 Agent 修复问题 |
| `supplier_agent_status` | 查询会话轨迹、Diff 或列出会话 | 查看工具调用记录、`fileDiffs` 与状态 |

## 写边界与安全规范

- 在本地项目改动时，`cwd` 传目标工作区的**绝对路径**（工具内部已做 `realpathSync` 路径逃逸校验与命令安全闸，同时兼容 Windows `&&` 与 PowerShell）。
- 子 Agent 处于 `workspace_write` 运行期间，主代理与原生蜂群工人不要同时编辑同一批文件；任务返回后检查 `filesModified` / `fileDiffs` 并独立复核结果。
- 严禁在 Prompt 中把 Antigravity 原生凭据、Token 或与任务无关的敏感密钥交给第三方供应商。
