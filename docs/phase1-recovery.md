# 第 1 批数据库与源码恢复

本机 PostgreSQL 的会话、消息、回复、发件箱和腾讯回执始终保存在同一套业务表中。第 1 批的九张表存放 Agent、角色及其版本、工作区、渠道用户、会话归属、运行身份、绑定请求和导入来源。

## 核对恢复材料

升级前使用 PostgreSQL 导出的同一只读快照计算摘要并执行 `pg_dump`。旧 SQLite 使用在线备份接口。备份目录中的 `manifest.json` 记录原始库的版本、表摘要、第 14 次回复证据和文件校验值。随后另存的 `identity-import.json` 包含明确选定的 v7 角色、主会话来源和旧授权元数据。该文件及备份均需仅允许本机所有者读取。

第 1 批从实际工作树打包。演练目录的 `working-source.tar.gz` 包含独立后端、前端页面、迁移、测试及启动器。`result.json` 记录源码包 SHA-256、运行构建以及实测结果。工作树存在未提交改动时，以归档和运行构建作为恢复依据。

在 `backend/` 执行以下命令可对已验收构建再做配套快照。将参数替换成验收报告中的实际路径。

```sh
.venv/bin/python -B scripts/backup_agent.py --output ../backups/phase1/post-upgrade --drill-result /绝对路径/result.json
```

## 代码或 Schema 回退

1. 在受保护的监控页检查正在处理的回复，等待生成和投递完毕。对回报状态为 `delivery_unknown` 的消息保留原状，核对腾讯回执后再决定后续处置。记下服务构建、最后一条入站消息、最后一次投递和当前 Schema。保存当前数据库与源码的配套快照。
2. 停止当前小肥鱼 Uvicorn，核对 PID、监听地址及工作目录。让本机启动器保持关闭。保留当前数据库目录和事务日志。
3. 用第 1 批程序、原数据库连接执行 `.venv/bin/python -m alembic downgrade 0003_monitor_sessions`。降级事务把身份表原地改名为 `*_saved`。PostgreSQL 外键仍关联原有行，聊天业务表和序列继续使用。这一步保留从备份完成到服务停止之间已入库的 QQ 消息和回执。
4. 把升级前的 `source.tar.gz` 解到单独目录，使用其 `backend/uv.lock` 安装环境。将原数据库连接、监控令牌和模拟渠道令牌通过受保护的服务环境提供给这个进程。绑定本机地址，运行旧源码和第 1 批提供的只读启动入口。例如在旧版的 `backend/` 执行以下命令。这里的 `PYTHONPATH` 只指向单独归档的第 1 批脚本目录。

   ```sh
   PYTHONPATH="/第1批源码/backend/scripts" .venv/bin/python -m uvicorn rollback_monitor:readonly_app --factory --host 127.0.0.1 --port 18764 --no-access-log
   ```

   该入口关闭回复 worker 和 QQ，模拟入站返回 HTTP 503。监控仍可登录并读取历史。用监控核对第 14 次回复和上一版本上线后新增的消息、状态和回执。维护窗口内 QQ 新到事件依赖腾讯的会话恢复能力，不能保证平台会补发全部事件。
5. 恢复第 1 批时，先停止只读监控。以第 1 批源码对**同一数据库**执行 `.venv/bin/python -m alembic upgrade head`。迁移将整套留存表恢复原名，保留角色版本、授权、主人绑定和运行审计。在恢复真实 QQ 前确认源码构建、Schema、原始角色摘要和固定会话编号。
6. 停机恢复后，对照原备份清单检查第 14 次原生引用、出站消息、腾讯追踪字段，以及跨版本新增的业务记录。第 0 批的证据摘要包含房间最新序号；群聊继续收发时，该序号会增加。使用[本机核查脚本](../backups/phase1/live/compare_history.py)从已校验的升级前归档读取原序号，复算整组运行、消息、回执和事件的摘要。最后启动独立后端，核对 QQ 的新连接时间和投递状态。

数据库损坏时将 `chat.pgdump` 恢复到**新的数据库**。若原库已有较新业务数据，先从可读原库、WAL 或更近快照恢复增量并核对消息、运行和投递的关联，再切换连接。只有旧备份时，无法据此还原其时间点以后的新增消息。

## 在隔离实例复演

```sh
.venv/bin/python -B scripts/phase1_drill.py /绝对路径/升级前备份 --output ../backups/phase1/drills --uv-cache .runtime/uv-cache
```

脚本需要 macOS、匹配生产主版本的 PostgreSQL 工具和已填充的离线依赖缓存。临时集群只监听自己的 Unix 套接字。内核拒绝外部 IP、生产端口和旧 DSH 文件读取。演练从备份恢复、导入角色、生成一条带模拟腾讯回执的新 QQ 记录，然后实际启动旧版只读监控和重新升级后的服务。它还执行整个独立后端测试套件和三项上下文评估。真实收发仅由正式服务处理。
