# 任务时钟与可中断等待

插件默认关闭。可选择 GPT-6.3 Astra 的本机 Persistent 模式，或为单独的模型路由提供通用时钟。两种用法共用一个插件实例。

## GPT-6.3 Astra 持续模式

在 DSH 0.3.0-rc.2 的 `llm-pi-ai` 中，选一个已经能通过 `openai-responses` 访问 Astra 的提供方。模型 ID 支持 `gpt-6.3-astra` 和 `gpt-6.3-astra-fast`，也可以带 `openai/` 前缀。该模型需要有 `medium: medium` 档。网关还需支持 `reasoning.effort="disabled"`、请求末尾的 developer 消息和普通函数工具。

在当前 profile 的 `cordis.patch.yml` 中，把下面的字段合入已有的两项，替换示例提供方和模型名。保留原有凭据引用、地址、上下文限制、其他依赖和固定档位。已有 `inject` 时将 `astraClockReady` 追加到列表。不要把 `persistent` 写进 `reasoningEfforts`，该版本的 pi-ai 配置校验只接受内置的档位名。

```yaml
- id: llm-pi-ai
  inject: [astraClockReady]
- id: task-clock
  disabled: false
  config:
    provider: example
    model: gpt-6.3-astra
    astraClock: local
```

重启 DSH，在模型选择器中选定 Astra，再选 `Persistent`。同一模型可切回原有的固定档位。未设置普通档默认值时使用 `medium`，明确的路由默认值优先。插件只装饰该模型的 pi-ai 适配器，复用宿主的凭据和请求头，不会为其他模型新增选项。遇到网关明确拒绝 `disabled` 的 HTTP 400 时保留原错误和档位，可以手动切到普通档。

在 dsh-tui 的 DSH 后端，用 `/model` 选定模型，再用 `/effort persistent` 开启。选中后即可发送任务，无需再执行 `/astra`。`/effort status` 查看当前档位，`/effort medium` 切回普通档。若运行的是其他后端，应使用该后端自己的模型设置。

如果此前使用独立的持续模式路由，可以在上面的 `config` 里额外填写 `legacyProvider: example-long-task`。此兼容入口要求旧路由仍使用相同模型 ID、`reasoning: medium` 和 `medium: disabled` 映射。新会话建议使用普通路由的 `Persistent` 档。旧版已写入历史的提示仍会保留。

### 运行与恢复

- 主会话在每次请求末尾收到一条动态时间提示，同一秒内的连续步骤复用读数。新的时间提示不会进入聊天历史。真实的时钟调用和结果照常保留。子代理、侧聊、标题和压缩请求不使用主会话的持续提示和时钟工具，继承到的持续档按普通 `medium` 调用。
- `clock_curr_time` 返回 UTC 和当前截止时间。`clock_sleep` 接受 1 至 43,200,000 毫秒的整数 `duration_ms`，返回唤醒原因、耗时、UTC 和截止时间。新输入会唤醒等待，同一条排到下一轮的消息只唤醒一次。明确停止会取消本轮。工具受宿主权限控制。自定义 `toolPrefix` 会替换工具名中的 `clock`。
- 每轮初始预算为 24 小时。经过 12 小时后的下一步重新获得 24 小时，停机期间照常计时。用户的更短期限和停止请求优先。任务完成即可结束，持续模式可能产生多次计费请求，不会在后台定时启动任务。
- `/astra` 查看本轮状态。进程异常退出后，重新打开原会话并选择原来的持续档，执行 `/astra recover`。插件通过 DSH 日志中的回合、步骤时间和模型选择重建预算，用一条明确的继续请求接续最近标记为 `interrupted` 的任务，无需曾经调用时钟。只有该轮请求头能确认中断步骤使用持续档时才允许恢复。恢复不会重放等待。新任务、已完成的回合、手动停止、普通错误和继承的分叉历史不能借此恢复。

### 停用与验证

回退、停用或卸载前，先将当前会话切回普通档位，移除 `llm-pi-ai.inject` 中的 `astraClockReady`，再还原原有时钟配置或停用插件，并重启宿主。保留这项依赖却禁用插件会让 pi-ai 等待缺失的服务。本地档位使用 0.3.0-rc.2 的适配器注册和模型目录结构，宿主升级后请先验证。

在仓库根目录执行 `node --test packages/task-clock/tests/*.test.mjs`。安装 npm 版 DSH 后还可运行 `node scripts/verify-astra-profile.mjs <DSH包目录>`，例如 `node scripts/verify-astra-profile.mjs "$(npm root -g)/@deepseek-ai/dsh"`。可选的第二个参数是要验证的已安装时钟包目录。检查在临时 profile 中启动两个进程，使用本地 Responses 测试服务，覆盖普通档位、时钟、插话、停止、工具白名单、权限拒绝、辅助调用和跨进程恢复。

## 通用时钟

为一个明确指定的提供方和模型组合提供 UTC 读时与可中断等待工具。在当前 profile 的 `cordis.patch.yml` 中替换以下示例值并重启 DSH。

```yaml
- id: task-clock
  disabled: false
  config:
    provider: example
    model: long-task
    toolPrefix: task_clock
```

- `task_clock_now` 返回当前 UTC 时间和本轮的本地参考期限。
- `task_clock_sleep` 接受 `duration_ms`，最长 12 小时。新输入、取消或结束本轮会中断等待。
- 每个 Agent 在每轮单独计时，起始预算为 24 小时。满 12 小时后的下一步刷新参考期限。系统提示仅对选定模型生效，历史消息只附加时间戳。切换普通模型后不再声明这两个工具。

`toolPrefix` 可省略。为了避免与其他工具重名，可使用以小写字母开头、包含小写字母、数字和下划线的前缀，最多 40 个字符。通用模式仅在运行中的 DSH 会话内计时。关闭宿主后状态不保留，两种模式都无法延长宿主自身的运行时限。
