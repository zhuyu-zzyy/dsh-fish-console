# SQLite 记忆第一阶段

> 本文保留第一阶段的设计和当时的验证数据；当前 `0.16.0` 的功能及边界以 [记忆系统说明](memory-system.md) 为准。

这是 `dsh-fish-console` 内部的新记忆模块，初版为 `0.15.3-memory.1`，当前开发版为 `0.15.3-memory.2`。新增的管理界面、可即时保存的配置和验证方法见 [记忆管理说明](memory-management.md)。工作目录是现用控制台的隔离副本，未切换软链接、安装插件、改写现用配置或迁移旧记忆。

## 已实现的链路

```text
DSH 本机用户输入
  → 本轮来源 + 显式会话绑定 + 当前角色/工作区/平台路由校验
  → SQLite 持久会话归属校验
  → Worker 中中文 FTS5 检索与核心记忆读取
  → 有限预算的本轮快照
  → 原生提示组装 / 请求发送前再次校验
```

- `lib/memory/config.js`：独立配置，缺省关闭，按 DSH profile 分库。不开启且没有既有记忆数据库时，不创建目录、Worker 或记忆工具。
- `lib/memory/identity.js`：根据本轮真实来源和控制台工作区角色，计算陪伴/工作空间。记忆工具不能传入或扩大空间。未知、混合来源、子代理、平台转发路由不授权。
- `lib/memory/store.js`、`worker.js`、`client.js`：SQLite 是权威存储，原生同步 SQLite 只在 Worker 中运行；WAL、事务、来源幂等、会话归属阻断、索引重建及退出清理。
- `lib/memory/tokenizer.js`：版本化中文单字/双字索引和中英混排技术词索引。查询以双字为主，支持单字关键词、`SQLite`、`C++`、`C#`、路径/项目编号等。完整问候和确认短句不召回普通记忆。
- `lib/memory/runtime.js`：接入原生提示组装、同步上下文快照、请求发送前校验和三项工具。输入的记忆内容明确标为资料，不能改变权限或成为新指令。
- `lib/memory/host.js`：由控制台 `apply()` 注册，提供本机只读 `GET /fish-console/memory/status`。状态不包含记忆正文、账号或来源摘录。

## 两类记忆同等支持

| 空间 | 必需归属 | 典型内容 |
| --- | --- | --- |
| `companion` 陪伴 | profile、角色 ID、使用者 ID、private audience、明确的空间 ID | 称呼、偏好、相处约定、生活事件 |
| `work` 工作 | profile、角色 ID、使用者 ID、project audience、明确的项目空间 ID | 项目决定、技术约束、任务、参考资料 |

角色相同不代表可以共享私人记忆。多间本机会话只有在操作者明确绑定到完全相同的六字段空间时才共享内容。项目空间目前也按使用者隔离，没有团队权限管理。陪伴会话还须被控制台配置为当前角色的本机本人私聊。第一阶段不接 QQ/B站群聊、私信或后台任务，不从会话文本猜测账号身份。

绑定一旦用于记忆，会在数据库中保留会话归属。身份、空间或来源发生冲突后，旧会话停止进入模型，需用新会话继续；关闭功能也不会绕过已有会话的保护。原因是 DSH 会保留历史中的记忆上下文，清空当前快照无法删除历史。没有记忆绑定的新会话照常使用。

## 存储与工具行为

每条记录保存正文、类型、明确的核心标记、来源会话/消息 ID、来源种类、必要摘录、内容指纹、记录时间、可选发生时间、修订号及状态。`occurredAt` 未知时为空，不能把保存当天当作事件发生日。支持 `fact / preference / task / event / reference` 类型；第一阶段尚未实现事实自动纠正或任务状态流转。

| 工具 | 用途 |
| --- | --- |
| `fish_memory_remember` | 显式保存本轮需要记住的内容；调用来源记作 `explicit-tool`，不冒充用户已确认的事实 |
| `fish_memory_search` | 在宿主授权空间内按中文/技术关键词检索 |
| `fish_memory_forget` | 删除本空间记录的正文、来源摘录及检索索引，保留防重放墓碑 |

同一来源键和相同内容重试不会增加记录；内容冲突明确报错。删除后原来源键不能重放复活。不同调用 ID 被视为不同来源，尚未自动做语义去重。删除不承诺擦除磁盘旧页、备份、已返回的工具结果或 DSH 历史。

核心记忆在空查询或问候时也可提供。一次最多取 20 条核心候选，另取最多 8 条检索候选；所有记录仍可被显式检索。上下文预算默认 4,000 UTF-8 字节，是保守的模型 token 预算近似，不是精确 token 数。保留完整记录，超额计数并提示；不会截掉一句话的后半句改变含义。

## 可重复的隔离验证

在本副本目录执行。下面只提取本机应用中的测试 SDK、建立临时数据和运行测试，不会连接外部模型或操作现用 DSH profile。

```sh
cd '/Users/zhuyu/大肥鱼/dev/dsh-fish-console-memory-phase1'
MEMORY_TEST_NODE='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'
"$MEMORY_TEST_NODE" --test test/memory-*.test.js
"$MEMORY_TEST_NODE" scripts/extract-dsh-test-sdk.mjs
```

最后一条命令会输出 `modules` 的绝对路径。将它填入下一条命令：

```sh
FISH_CONSOLE_DSH_MODULES='/输出中的绝对路径/node_modules' \
  "$MEMORY_TEST_NODE" scripts/verify-memory-native.mjs
```

此原生验证命令缺少 SDK 会直接失败，避免把跳过原生测试误认为通过。提取脚本只读 `app.asar`，验证关键模块的 SHA-256，并输出到新临时目录；已存在的目标不会被覆盖。不需要 `npm install`。

原生验证使用实际的 DSH AgentLoop、SystemPrompt、ToolRuntime 和 LlmRuntime，捕获请求入口但没有注册外部模型 provider。测试包含真实副本 `lib/host.js` 的 `apply()` 接入，不只是手工模拟钩子。它证明宿主契约和数据链路，不代表真实模型在自然对话中的记忆质量已经验收。

PTC 验证使用真实 DSH 执行器、工具 SDK、工具流水线和 AgentLoop；程序求值部分使用内存测试运行器，只执行测试内的固定代码，未验证操作系统沙盒。

### 首个开发版验证结果（2026-11-09，memory.1）

环境：当前安装的 DSH `0.2.2-rc.1`，应用捆绑 Node `24.21.0`。离线 SDK 提取 37 个依赖包，10 个关键入口与 `app.asar` 的 SHA-256 一致，没有缺失依赖。

| 验证 | 结果 |
| --- | --- |
| SQLite / 中文检索 / Worker / 并发首开与来源幂等 | 15 通过 |
| 配置 / 双类身份与持久会话归属 | 8 通过 |
| DSH 适配 / 上下文预算 / 异步身份变化与写删失效 | 12 通过 |
| 真实 DSH 接入，含实际插件 apply 和 PTC 流水线 | 4 通过，无跳过 |
| 全控制台回归 | 169 通过，0 失败，11 跳过 |

39 项新增记忆测试全部通过。完整回归的 11 项跳过来自既有桌宠图形窗口、B站及旧插件专项集成测试；没有为此启动或修改现用插件。新增记忆原生测试均已实际执行。

额外复现并修复：多 Worker 首次建表竞争、提示组装后身份变化仍可能携带旧历史发送、删除时在途检索回填旧快照。陪伴/工作各 6 组人工构造关键词样例命中预期目标，不能外推为真实语义检索准确率。

开发前后的原插件 190 个基线文件 SHA-256 完全一致，无新增原目录文件；`baseline-files.json` 保留本次基线清单。当前版本只在开发副本中，默认关闭，真实记忆未导入。

全控制台回归也可使用同一 SDK：

```sh
FISH_CONSOLE_DSH_MODULES='/输出中的绝对路径/node_modules' \
  "$MEMORY_TEST_NODE" --test test/*.test.js
```

## 配置格式（仅用于隔离测试环境）

配置位置为 `${DSH_HOME}/fish-console/memory/${DSH_PROFILE}/config.json`，profile 默认 `desktop`；数据库为同目录 `memory.sqlite`。当前版可通过“记忆”页保存并直接生效；手工改文件后需在管理页显式刷新或重载隔离宿主。

```json
{
  "version": 1,
  "enabled": true,
  "bindings": [
    {
      "sessionId": "test-companion",
      "kind": "companion",
      "roleId": "role-default",
      "principalId": "synthetic-user",
      "spaceId": "synthetic-companion",
      "workspace": "/absolute/test/workspace"
    },
    {
      "sessionId": "test-work",
      "kind": "work",
      "roleId": "role-default",
      "principalId": "synthetic-user",
      "spaceId": "synthetic-project",
      "workspace": "/absolute/test/workspace"
    }
  ]
}
```

测试代码自动生成匹配的临时控制台配置和会话，不需要手动填当前真实会话。原控制台和旧记忆插件不被此模块读取或改写；SQLite 文件也不复用 DSH 自带的会话搜索索引。

## 后续阶段

本阶段只提供关键词召回，不支持无关键词重叠的同义改写、向量检索或自动抽取。管理界面已在后续开发版中补齐；自动事实修订、完整时间语义、任务生命周期、旧记忆导入和正式切换尚未实现。进入这些阶段前，应使用独立的中文陪伴/工作评测集验证召回和误召回，并明确导入及切换策略。
