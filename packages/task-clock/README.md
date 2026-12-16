# Persistent 持续模式与任务时钟

在插件市场搜索 `gpt-6.3-astra`、`Persistent` 或「持续模式」即可找到本插件。英文名为 **Persistent Mode and Task Clock**。原「任务时钟与可中断等待」沿用包名 `@onlyfeng/dsh-task-clock` 和组件 ID `task-clock`，升级无需重复安装。

| 模型 | 可用功能 |
| --- | --- |
| 兼容的 GPT-6.3 Astra 和 Astra Fast | 自动注册 Persistent 档，支持任务计时、可中断等待和中断恢复。进程意外退出后，可在原会话手动恢复。 |
| 其他模型 | 可按提供方和模型配置[通用时钟](#通用时钟)，提供读时与可中断等待。Persistent 档和跨进程恢复仅适用于上述 Astra 模型。 |

## 启用 GPT-6.3 Astra 持续模式

支持 DSH `>=0.3.0-rc.2 <=0.3.0`，已验证 `0.3.0-rc.2` 和 `0.3.0-rc.3`。从插件 `0.3.0` 开始，如果已经能通过 pi-ai 的 Responses 路由使用兼容的 Astra 普通档，安装和启用后就能选择持续档，无需编辑 YAML。

1. 桌面端在「插件 → 发现」添加[插件索引](https://onlyfeng.github.io/dsh-plugins/market.json)，安装「Persistent 持续模式与任务时钟」。如果没有「发现」标签页，请先在「插件 → 实验性插件」启用「自定义插件索引」。
2. 打开已安装的插件详情页。在「包含的组件」中打开任务时钟开关。包和组件分别有开关，安装后组件默认关闭。
3. 首次启用时默认自动检测。查看本页「Astra 持续模式」下的模型列表，标注「已注册」的模型可以使用持续档。若只希望一个模型提供该档位，选择提供方、模型并保存。切回「自动」可恢复所有兼容模型。保存只写时钟插件自己的配置，建议在当前任务完成后切换范围。
4. 在会话模型选择器里选择对应的模型，再选 `Persistent` 发送任务。保留已有普通档和宿主默认模型。选回普通档即可结束持续模式。若已有会话的选择器仍显示旧目录，请重新打开选择器或重启宿主。

**dsh-tui** 使用 DSH 后端。桌面端与 TUI 的 profile 彼此独立，请在需要的 profile 中安装。支持组件管理的 TUI 可运行 `/plugin enable task-clock` 并确认。再用 `/model` 选定已有的 Astra 模型，执行 `/effort persistent` 即可发送任务。用 `/effort status` 查看档位，`/effort medium` 切回普通档。无需再执行 `/astra`。

### 检测条件和排查

- 在「设置 → 模型」配置提供方和凭据，确保普通档已经可用。插件检查 DSH 当前提供方目录，复用已有凭据和请求头，不会添加网关、改写提供方或发送试探性推理请求。改动模型配置后可以按「重新检测」。
- 需要 `llm-pi-ai` 的 `openai-responses` 路由和 `gpt-6.3-astra` 或 `gpt-6.3-astra-fast` 模型，ID 也可以带 `openai/` 前缀。模型须支持 developer 消息及 `medium: medium` 普通档。只配置部分普通档时，只会在已有档位上追加 Persistent。不要手动把 `persistent` 写入 `reasoningEfforts`，也不要将普通档改为 `medium: disabled`。
- 「可选择」表示该路由在当前保存的范围之外，通过了本机检查。设置页和运行时都会使用 pi-ai 解析后的协议、档位和模型兼容性，支持直接改选继承目录默认值的模型。只读检测接口通过 DSH 连接返回提供方 ID、模型 ID 和检测结果。保存后以「已注册」和会话选择器为准。未列出时先检查凭据与模型 ID。
- 网关还需接受 `reasoning.effort="disabled"`、请求末尾的 developer 消息和普通函数工具。网关明确拒绝 `disabled` 的 HTTP 400 会保留错误和档位，手动切回普通档即可。

### 升级和手动部署

旧版通用时钟继续使用原配置。已有 `astraClock: local` 的用户保留指定路由，插件不会扩大启用范围。此前手工加过 `llm-pi-ai.inject` 的用户升级后可移除其中的 `astraClockReady`，保留其他依赖。旧配置仍可运行，**停用或卸载前务必移除该旧依赖**，否则 pi-ai 会等待缺失的服务。

如果旧版指定的提供方或模型为空，打开插件详情页，点击「恢复自动检测」后即可重新选择。此操作只切换插件的检测范围，不会改动提供方配置。

没有图形设置页时，可在当前 profile 的 `cordis.patch.yml` 合并以下条目。只需启用组件即可自动检测。

```yaml
- id: task-clock
  disabled: false
```

若要固定一个模型，可在上面条目中设置下列 `config`。提供方使用路由 ID，模型名必须与实际 ID 一致。改为 `astraClock: auto` 可恢复自动检测。

```yaml
  config:
    provider: example
    model: gpt-6.3-astra
    astraClock: local
    useModelDefault: true
```

自动检测和从插件页保存的指定模型都沿用提供方的默认推理档位。旧版指定路由未设置 `useModelDefault` 时，如果提供方没有默认档位，继续沿用原来的 `medium` 回退行为。

此前使用独立持续路由的用户可以保留 `legacyProvider`。旧路由需要 `reasoning: medium` 和 `medium: disabled` 映射。界面切换目标时以 `legacyModel` 保留原模型 ID。新用户无需创建旧路由。

如果把 `astraClock` 设为 `off`，插件只在已指定提供方和模型且未保留旧版专用路由时启用通用时钟。其他情况下时钟保持空闲，可在插件页点「启用自动检测」恢复 Astra 功能。

### 运行与恢复

- 主会话在每次请求末尾收到一条动态时间提示，同一秒内的连续步骤复用读数。新的时间提示不会进入聊天历史。真实的时钟调用和结果照常保留。子代理、侧聊、标题和压缩请求不使用主会话的持续提示和时钟工具，继承到的持续档按普通 `medium` 调用。
- `clock_curr_time` 返回 UTC 和当前截止时间。`clock_sleep` 接受 1 至 43,200,000 毫秒的整数 `duration_ms`，返回唤醒原因、耗时、UTC 和截止时间。新输入会唤醒等待，同一条排到下一轮的消息只唤醒一次。明确停止会取消本轮。工具受宿主权限控制。自定义 `toolPrefix` 会替换工具名中的 `clock`。
- 在提供方设置中删除正在等待的模型时，该模型的等待会立即结束。请选用可用模型后继续。其他仍可用的模型保留原来的等待和截止时间。
- 每轮初始预算为 24 小时。经过 12 小时后的下一步重新获得 24 小时，停机期间照常计时。用户的更短期限和停止请求优先。任务完成即可结束，持续模式可能产生多次计费请求，不会在后台定时启动任务。
- `/astra` 查看本轮状态。进程异常退出后，重新打开原会话并选择原来的持续档，执行 `/astra recover`。插件通过 DSH 日志中的回合、步骤时间和模型选择重建预算，用一条明确的继续请求接续最近标记为 `interrupted` 的任务，无需曾经调用时钟。只有该轮请求头能确认中断步骤使用持续档时才允许恢复。恢复不会重放等待。新任务、已完成的回合、手动停止、普通错误和继承的分叉历史不能借此恢复。
- 同一轮内切换提供方或模型会重新计时。例如从 Astra 恢复后改用 Astra Fast，又发生意外中断，请选择最后实际发送请求的 Astra Fast 持续档恢复。该模型沿用切换后的计时。
- 升级前已通过旧版专用路由恢复过的任务，如果再次中断，请保留原有的旧路由提供方和模型，直到恢复完成。0.2 的通知无法单独证明当时的 `medium` 是持续档。新版会在实际使用持续档时记录路由类型。

### 停用与验证

停用前先在会话切回普通档，然后在插件详情页关闭组件。旧版升级用户请先阅读上面的依赖说明。持续模式依赖 pi-ai 适配器内部注册表，升级到 DSH 0.3.1 或更新版本前需重新验证。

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
- 标准模式只提示当前步骤允许的时钟工具。PTC 模式通过 `run_code` 内的 `tools.task_clock_now` 和 `tools.task_clock_sleep` 调用，以该步骤的 SDK 声明为准。DSH `0.3.0-rc.3` 的聊天模式不提供时钟工具。PTC 和聊天模式均不附加通用时钟时间戳。
- 每个 Agent 在每轮单独计时，起始预算为 24 小时。满 12 小时后的下一步刷新参考期限。系统提示仅对选定模型生效，历史消息只附加时间戳。切换普通模型后不再声明这两个工具。

`toolPrefix` 可省略。为了避免与其他工具重名，可使用以小写字母开头、包含小写字母、数字和下划线的前缀，最多 40 个字符。通用模式仅在运行中的 DSH 会话内计时。关闭宿主后状态不保留，两种模式都无法延长宿主自身的运行时限。
