---
name: 快速开始
description: 安装插件、发布一个入站 A2A server、调用它，并把远端 A2A agent 接入为模型工具
update-time: 2026-12-15
---

# 快速开始

[English](getting-started.md) · **中文**

本页从一个全新安装走到两个可用方向：远端 A2A 客户端调用这个 DSH，以及这个 DSH
调用远端 agent。表单逐字段说明见[运维指南](operations.zh.md#面板)，完整报文格式
见 [HTTP API 参考](../reference/http-api.zh.md)。

## 开始之前

需要 DeepSeek Harness `0.4.1-alpha.2`（已核对的版本；其他 0.4.x 受支持，较早的 0.3.x 最低仍支持到
`0.3.0-rc.2`）和运行中的 web 应用，
默认地址为 `http://127.0.0.1:3080/`。基础 `web` profile 已挂载插件用到的全部服务；
自定义组合见[宿主服务](operations.zh.md#宿主服务)。

## 安装与验证

```sh
dsh plugin --profile web add @hanphone/dsh-a2a
```

在 harness checkout 内可用它的启动器：

```sh
cd deepseek-harness
pnpm dsh plugin --profile web add @hanphone/dsh-a2a
```

重启 web 应用（`dsh web` 或 `pnpm dsh web`）。刷新页面不够：浏览器端 bundle 在宿主
启动时才被扫描。

验证插件已挂载：

```text
/a2a status
```

命令返回含 `inbounds` 与 `outbounds` 的 JSON 快照。同一份快照也在
`GET http://127.0.0.1:3080/a2a/api`（需要已登录的 DSH web 会话，见
[HTTP API](../reference/http-api.zh.md#1-面板-api)）。

## 发布一个入站 server

打开 **设置 → A2A 连接 → 入站 Servers**，填写创建表单（名称、版本、preset、**必填
Bearer Token**、描述）并提交。实例启用，并在设置 token 后发布：

```text
http://127.0.0.1:3080/a2a/<id>
http://127.0.0.1:3080/a2a/<id>/agent-card.json
```

不需要填写技能。卡片宣告所选 preset 技能目录中模型可调的条目；解析不到时回退到
内置 `chat` 技能。

读取卡片：

```sh
curl -sS http://127.0.0.1:3080/a2a/<id>/agent-card.json
```

返回 A2A `AgentCard`，含 `name`、`version`、`supportedInterfaces`、
`capabilities` 与 `skills`。配置了 Bearer Token 的实例还会声明 `bearer` 方案；
token 明文永远不会出现在卡片里。

发送任务：

```sh
curl -sS http://127.0.0.1:3080/a2a/<id> \
  -H 'content-type: application/json' \
  -d '{
    "jsonrpc": "2.0",
    "id": "1",
    "method": "SendMessage",
    "params": {
      "message": {
        "role": "ROLE_USER",
        "parts": [{ "text": "Reply with exactly OK" }],
        "metadata": { "skill": "chat" }
      }
    }
  }'
```

`SendMessage` 阻塞到任务落定。成功响应的任务处于 `TASK_STATE_COMPLETED`；
可见回复是 `result` artifact。工具调用、工具结果与 reasoning 不是 artifact。
复用同一个 `contextId` 可继续同一段对话；复用同一个 `messageId` 可幂等重试。

要接收进度而不是阻塞等待，用 `SendStreamingMessage` 带
`Accept: text/event-stream` 与 `curl -N`；已创建的任务改用 `SubscribeToTask`。
方法表与帧格式见[HTTP API：A2A 端点](../reference/http-api.zh.md#2-a2a-端点)。

每次调用都要加（token 是必填的）：

```sh
-H 'authorization: Bearer <token>'
```

## 连接一个远端 agent

需要远端 agent 的 AgentCard URL；若远端要求鉴权，还要 token。

在 **设置 → A2A 连接 → 出站 Servers**：

1. 粘贴 AgentCard URL（和 token），点 **导入**。
2. 核对读到的名称、版本、描述、端点与技能。
3. 确认本地名称、preset、超时，点 **连接**。

连接成功的卡片显示状态、导入技能数与已注册工具数。每个启用的远端技能变成一个模型工具：

```text
a2a__<连接名>__<技能 id>
```

连接名 `weather`、远端技能 `chat` 对应工具 `a2a__weather__chat`。参数为：

```json
{
  "prompt": "要发给远端 agent 的任务或指令",
  "taskId": "可选：续接一个被中断的远端任务"
}
```

默认的 Agent 模式（`ptc`）preset 只把 `run_code` 暴露为模型可直接调用的工具；
`a2a__weather__chat` 是 SDK 绑定，在程序里以
`tools.a2a__weather__chat({ prompt: "…" })` 调用。legacy `standard` 才把它作为
直接工具暴露。

让模型使用它：

```text
用 a2a__weather__chat 工具，prompt 为 "Reply with exactly OK"，原样显示结果。
```

远端任务失败会抛出带远端消息的工具错误；`INPUT_REQUIRED` 与 `AUTH_REQUIRED`
以文本返回并带上远端 `taskId`，模型可以用该 id 继续。

## 检查两个方向

```text
/a2a inbound list
/a2a outbound list
/a2a tasks
/a2a sessions
```

面板的 **连接与任务** 页把同样的数据展示为对端、会话、任务三张表，带取消与关闭操作。

接下来：[核心概念](concepts.zh.md)解释实例、preset 与会话的关系；
[运维指南](operations.zh.md)讲面板与配置；[排障](troubleshooting.zh.md)处理
空回复、401 与连接失败。
