# Persistent 持续模式与任务时钟

在插件市场搜索 `gpt-6.3-astra`、`Persistent` 或「持续模式」即可找到本插件。英文名为 **Persistent Mode and Task Clock**。原「任务时钟与可中断等待」沿用包名 `@onlyfeng/dsh-task-clock` 和组件 ID `task-clock`，升级无需重复安装。

| 模型 | 可用功能 |
| --- | --- |
| 兼容的 GPT-6.3 Astra 和 Astra Fast | 自动注册 Persistent 档，支持任务计时、可中断等待和中断恢复。进程意外退出后，可在原会话手动恢复。 |
| 其他模型 | 可按提供方和模型配置[通用时钟](#通用时钟)，提供读时与可中断等待。Persistent 档和跨进程恢复仅适用于上述 Astra 模型。 |

## 启用 GPT-6.3 Astra 持续模式

本仓库的 DSH 0.4 候选支持 `>=0.4.0-rc.1 <=0.4.0`。在市场版本列表手动选择兼容的 `next` 候选；`latest` 的 `0.6.3` 留给 DSH `0.3.0-rc.2` 至 `0.3.0`，不能用于 DSH 0.4。宿主更新后请分别核对桌面端和 TUI 实际使用的 profile，更新其中的插件。如果已经能通过 pi-ai 的 Responses 路由使用兼容的 Astra 普通档，安装和启用后就能选择持续档，无需编辑 YAML。

1. 桌面端在「插件 → 发现」添加[插件索引](https://onlyfeng.github.io/dsh-plugins/market.json)，安装「Persistent 持续模式与任务时钟」。如果没有「发现」标签页，请先在「插件 → 实验性插件」启用「自定义插件索引」。
2. 打开已安装的插件详情页。在「包含的组件」中打开任务时钟开关。包和组件分别有开关，安装后组件默认关闭。
3. 首次启用时默认自动检测。查看本页「Astra 持续模式」下的模型列表，标注「已注册」的模型可以使用持续档。若只希望一个模型提供该档位，选择提供方、模型并保存。切回「自动」可恢复所有兼容模型。保存只写时钟插件自己的配置，建议在当前任务完成后切换范围。
4. 在会话模型选择器里选择对应的模型，再选 `Persistent` 发送任务。保留已有普通档和宿主默认模型。选回普通档即可结束持续模式。若已有会话的选择器仍显示旧目录，请重新打开选择器或重启宿主。

**dsh-tui** 使用 DSH 后端。桌面端与 TUI 的 profile 彼此独立，请在需要的 profile 中安装。支持组件管理的 TUI 可运行 `/plugin enable task-clock` 并确认。再用 `/model` 选定已有的 Astra 模型。

### 在当前会话切换

从 0.5.0 起，空闲的主会话可用 `/persistent` 开启持续模式，再次执行可切回原来的档位。例如，先用 `high` 工作，在长任务开始前输入 `/persistent`，等任务结束后再输入一次，即可恢复 `high`。切换本身不会请求模型，也不会修改 TUI 保存的档位偏好。

| 操作 | 用途 |
| --- | --- |
| `/persistent` | 切换当前会话的下一次选择。请先结束正在进行或排队的任务。 |
| `/effort persistent` | 在 TUI 选定持续档并保存偏好。用 `/effort status` 查看，或用 `/effort high` 等可用普通档切回。 |
| `/astra` | 查看持续模式状态和时限。 |
| `/astra recover` | 接续符合条件的意外中断任务。 |

DSH 会记录会话的模型选择，重开时可能仍为 Persistent。插件只在当前会话实例内按提供方和模型记住切换前的档位，原来跟随默认时也会恢复该选择。若重启、原档失效或直接从选择器进入持续档，则优先使用提供方配置的有效普通档，其次是 `medium`，最后使用可用的第一个标准普通档。旧版专用持续路由请用模型选择器切回普通路由。若已有其他插件占用同名命令，可继续使用档位选择器。

从 0.5.2 起，调整插件范围或模型档位后，若当前模型仍可解析，即使持续档已消失，也可用 `/persistent` 退出。没有可用普通档时会跟随模型默认值。模型已删除或无法解析时，请在选择器中重选模型。若请求准备后用于映射持续模式的普通档发生变化，插件会拦下旧请求，请确认档位后重试。

### 检测条件和排查

- 在「设置 → 模型」配置提供方和凭据，确保普通档已经可用。插件检查 DSH 当前提供方目录，复用已有凭据和请求头，不会添加网关、改写提供方或发送试探性推理请求。设置页检测超过 15 秒时会提示失败，可按「重新检测」。未经复核的新模型不会保存。
- 需要 `llm-pi-ai` 的 `openai-responses` 路由和 `gpt-6.3-astra` 或 `gpt-6.3-astra-fast` 模型，ID 也可以带 `openai/` 前缀。模型须支持 developer 消息，并在 `low`、`medium`、`high`、`xhigh`、`max` 中至少有一个同名映射的普通档。仅提供 `low`、`high` 也可以。如果声明了 `medium`，应映射到 `medium`。插件只在已有档位上追加 Persistent。不要手动把 `persistent` 写入 `reasoningEfforts`。
- 「可选择」表示该路由在当前保存的范围之外，通过了本机检查。设置页和运行时都会使用 pi-ai 解析后的协议、档位和模型兼容性，支持直接改选继承目录默认值的模型。只读检测接口通过 DSH 连接返回提供方 ID、模型 ID 和检测结果。保存后以「已注册」和会话选择器为准。未列出时先检查凭据与模型 ID。
- 标准模式的网关还需接受 `reasoning.effort="disabled"`、会话中间的 developer 消息和普通函数工具；稳定前缀模式的要求见下节。若网关返回 HTTP 400 且明确拒绝 `reasoning.effort="disabled"`，插件会保留原始错误和当前档位，并提示检查路由。若正文指向 `tool_choice` 等其他字段，请按原始错误排查。

### 稳定缓存前缀（实验）

从 0.6.0 起，可以在插件页的「缓存前缀（实验）」中选择「稳定前缀」。默认「标准」保留原有请求协议。也可在 `task-clock` 组件配置中添加：

```yaml
  config:
    astraConfigurationUpdate: true
```

仅适用于同时支持 `configuration_update`、`additional_tools` 和 `reasoning.effort="disabled"` 的 Responses 网关。自动检测会对所有目标路由启用。只需一条线路时，请先固定提供方和模型。插件不会发送探测请求。网关拒绝时会显示原错误，不会换协议重发。启用切档声明时，若最终请求包含 `truncation: "auto"` 或 `reasoning.mode: "pro"`，插件会在发送前报错。

- **普通档基准**取自当前会话实例中同一提供方、同一模型最近一次成功的普通主请求。失败、取消、未消费的请求和迟到的旧步骤都不会覆盖已确认的普通档。普通请求没有指定推理强度时沿用其省略方式。没有成功记录或网关地址、协议兼容设置已改变时，采用当前提供方的有效默认固定档，缺省时优先选 `medium`。原生支持切档的 pi-ai 路由保留它自己的顶层强度和历史普通档声明。
- **切档和工具**在启动稳定前缀的用户消息前声明。先用 `configuration_update` 切换到 `disabled`，再用 `additional_tools` 声明允许立即使用的时钟函数。宿主延迟激活的工具和会话中覆盖时钟的同名外部工具保留原位置。工具白名单与执行权限继续生效。
- **连续回合**中，如果主会话、路由、工具和历史仍匹配，下一轮 Persistent 会在原位置重放已完成上一轮的切档、工具声明、每轮预算和时间项，在新用户消息前声明本轮预算，在尾部追加当前时间。新一轮独立计时，即便两个截止时间恰好相同，也会声明旧任务的时限不再适用。最多保留 512 个会话的前缀状态、每个前缀 64 组预算与时间提示；淘汰提醒时保留第一条、最近的新任务声明和当前截止声明。切档项和时间项不写入聊天记录，也不随进程重启恢复。
- **本轮回到标准协议**的情况包括无法原位重放历史时钟调用的声明、无法确认发起消息、`/astra recover`、宿主自动恢复、中途启用、切出后再进入、同轮历史改写或压缩、时钟回拨、路由或工具声明变化，以及普通档已不受支持。两轮之间的旧前缀若不匹配，会评估能否从新用户消息重新切档。回退不会延长固定时限。
- **最终请求校验**还会比较 pi-ai 序列化后的请求字段和输入前缀。例如，延迟工具撤销可能改写顶层 `tools`，即使宿主投影的工具列表未变。如果已提交的请求不再延续同一个前缀，本轮后续请求使用标准协议，不额外重发当前请求。仅在淘汰时钟提醒时允许忽略可确认归属的单文本提醒，切档、工具声明和其他输入仍须匹配。同一前缀发出的并发请求还会比较完整请求体。取消不代表请求没发出：迟到的响应仍可否决旧前缀；如果请求是否发出仍不明确，下一轮不复用该前缀。
- **切换设置**后，已准备的请求仍按原协议发出。停用 Astra 会保留开关状态。若模型目录读取失败，仍可在原指定模型上单独切回「标准」。切回普通档后不再注入持续模式声明。

例如，成功使用 `high` 后改选 `max`，尚未发出普通请求就执行 `/persistent`，持续模式仍沿用 `high` 的请求前缀。再次执行 `/persistent` 会恢复用户选中的 `max`。本地模拟网关验证了请求前缀和重试请求体，真实缓存命中率请以网关用量统计为准。

### 升级和手动部署

#### 0.6.4-dsh04.5（DSH 0.4 `next`）

- Persistent 的工作说明向官方靠拢：跟进已启动的操作直到完成或达到停止条件，交付前主动补验证，不因暂时没有可做的事就结束仍有用的工作。固定时限、用户停止和 DSH 权限不变。
- 每轮预算放在发起用户消息之前，当前时间放在输入末尾。滚动预算和当前时间改用秒级 UTC 文本，固定时限保留毫秒。连续回合仍在原位置回放这些提示，协议和缓存前缀规则不变。
- 同一秒的提醒即使显示文本相同，也能分别确认归属；Stable 淘汰其中一条时不会因此误退回 Standard。Stable 仍需显式开启，Standard 仍是默认。
- 从 `0.6.4-dsh04.4` 升级：先结束运行中的任务，刷新插件市场，在原 profile 的版本列表手动选择 `0.6.4-dsh04.5`。不需要迁移配置。DSH 0.3 保持 `0.6.3`。

> **English:** Persistent guidance now asks for end-to-end follow-through and verification, adapted to DSH tools and limits. Each turn declares its budget before the initiating user message and keeps the current time at the tail. Rolling times use second-resolution UTC; short fixed limits keep milliseconds. Stable prefixing remains opt-in with the same protocol checks. Select the next candidate in the same profile once published. No configuration migration is needed. This section documents unreleased working-tree changes.

#### 0.6.4-dsh04.4

- 稳定前缀现在对比 pi-ai 最终发出的 Responses 请求。同一基线的并发请求即使只在采样参数上有差异，也不会被当成同一请求。确认分叉后，本轮后续请求改用标准协议，不重发已提交的请求。
- 请求取消后，迟到的响应仍可否决旧前缀，但不能成为下一轮的基线。若无法确认某个已关闭请求是否发出，下一轮不复用该前缀。
- 从 `0.6.4-dsh04.3` 升级：先结束运行中的任务，刷新插件市场，在原 profile 的版本列表手动选择 `0.6.4-dsh04.4`。不需要迁移配置。DSH 0.3 保持 `0.6.3`。

> **English:** Stable checks the serialized Responses request. Real forks invalidate later reuse without resending a submitted call. Responses arriving after cancellation can disprove a prefix but cannot confirm it; unresolved dispatch blocks carry-over. Select `0.6.4-dsh04.4` in the same profile's market version list. No configuration migration is needed.

#### 0.6.4-dsh04.3

- 修复连续 Persistent 回合丢失请求前缀的问题。在同一主会话中，路由、工具和历史仍匹配时，标准模式原位回放时间提示，稳定前缀还会回放原切档和时钟声明。不会重新执行上一轮的时钟工具。
- 每轮独立计时。迟到的失败请求不会成为下一轮的回放来源；提醒达到上限时，仍保留用于结束旧任务时限的新任务声明。
- 从 `0.6.4-dsh04.2` 升级：结束正在运行的任务，在同一 profile 的插件版本列表刷新索引并选择 `0.6.4-dsh04.3`。包名和组件 ID 不变，无需迁移配置。若 Desktop 和 TUI 各装了一份，请分别升级。DSH 0.3 继续使用 `0.6.3`；此候选不从 npm 分发。

> **English:** On matching consecutive Persistent turns, Standard replays clock reminders in place and Stable also replays the original effort change and clock declarations. Each turn gets a fresh deadline, and results arriving late from a rejected attempt cannot seed the next turn. To upgrade from `0.6.4-dsh04.2`, finish the running task and select `0.6.4-dsh04.3` in the same profile's market version list. No configuration migration is required. DSH 0.3 stays on `0.6.3`.

0.6.2 按宿主为当前步骤选定的工具生成时钟提示。若会话用同名工具覆盖时钟，插件不会引导模型用该工具读时间或等待。只创建而未读取的持续模式请求不会改变本轮协议。被中间件拒绝的普通请求不会成为后续切档的基准。升级无需修改配置。

0.6.3 修正了压缩会话历史时的工具归属判断。步骤到期或结束后，仅凭名称无法确认归属的工具更新会保留。使用实验性稳定前缀时，已准备的请求若遇到端点或模型能力变化，会在发送前停止。重新发起请求即可使用新线路。发送前的校验失败不会让后续重试提前切回标准协议。网关的 400 错误明确指向本次切档位置时，插件会保留原错并附加排查提示。升级无需修改配置。

从 0.6.1 起，自动检测范围内的跨型号压缩会保留与时钟同名但描述不同的外部工具及其激活记录。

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

自动检测和从插件页保存的指定模型都沿用提供方的默认推理档位。旧版指定路由未设置 `useModelDefault` 且提供方没有默认档时，若模型支持 `medium` 则保留原来的 `medium` 回退行为。

此前使用独立持续路由的用户可以保留 `legacyProvider`。旧路由需要 `reasoning: medium` 和 `medium: disabled` 映射。界面切换目标时以 `legacyModel` 保留原模型 ID。新用户无需创建旧路由。

如果把 `astraClock` 设为 `off`，插件只在已指定提供方和模型且未保留旧版专用路由时启用通用时钟。其他情况下时钟保持空闲，可在插件页点「启用自动检测」恢复 Astra 功能。

### 设置每轮任务时限

从 0.4.0 起，插件页可以为新任务选择「每轮任务时限」。默认「自动续期」保留原行为。也可以选择 15 分钟、30 分钟或 1 至 48 小时的常用时长，点击「保存选择」。只改时限会保留当前模型范围和默认档位。

没有插件设置页时，在当前 profile 的 `task-clock` 组件 `config` 中添加 `astraMaxDurationMs`，单位为正整数毫秒。下面的自动检测示例将每轮限制为一小时。已有指定路由请保留原有字段。移除该字段可恢复自动续期。

```yaml
- id: task-clock
  disabled: false
  config:
    astraClock: auto
    astraMaxDurationMs: 3600000
```

- 主任务首次进入 Persistent 时开始计时。插话、工具调用、重试、压缩、切换模型和停机恢复都不会延长固定时限。修改时限对下一项新任务生效。普通档、通用时钟和子会话不执行此限制。
- 设置固定时限后，`clock_sleep` 和宿主重试等待会按最长 60 秒分段复查截止时间，便于从系统休眠中恢复后及时发现超时。复查只读本地时间，不会额外请求模型。
- 到期后，持续档停止安排后续请求和工具，正在等待的 `clock_sleep` 返回 `deadline`。若新消息恰好同时到达，仍报告到期，消息交由 DSH 处理。已发出的推理请求和已运行的普通工具可能稍后返回。需要立即中止时，请使用会话停止操作。
- `/astra` 显示当前状态。已到期的中断任务无法通过 `/astra recover` 续时，发送新的任务即可重新计时。回退到旧版插件前请先结束任务并移除时限设置，旧版不会执行固定时限。

### 运行与恢复

- 从 0.5.1 起，Persistent 主请求遇到流内错误 `gateway_concurrency_limit` 时，插件将其标记为 `RATE_LIMIT`，由 DSH 按提供方的重试策略处理。等待计入原任务时限，停止操作可取消等待。若重试次数耗尽或提供方关闭重试，本轮会以错误结束。请等并发空闲后再发送消息，`/astra recover` 仅用于意外中断。
- 流内错误码为空时，消息开头的 `gateway_concurrency_limit` 也可识别。若网关只留下通用错误说明，插件不会据此追加重试。
- 从 0.5.5 起，Persistent 主请求遇到明确的 `Upstream HTTP/2 stream failed` 流内错误，且 pi-ai 未提供 HTTP 状态码、仅返回 `PI_AI_ERROR` 时，插件将其标记为 `TRANSPORT`。DSH 按提供方的策略重试当前步骤。若本轮已报错结束，可在原会话发送“继续上轮任务”。
- 部分嵌套错误或 SSE 命名事件 `event: error` 的错误码可能在到达插件前丢失。若只剩上述断流文案，即使原因为模型、额度或凭据错误，DSH 也可能按提供方策略重试。
- 当 HTTP 400 明确拒绝 `reasoning.effort` 的 `disabled` 值时，插件会在原始错误后附加兼容性提示。提示只依据错误参数和诊断文字，忽略请求回显，不会自动切换档位或追加重试。
- 标准模式仍使用请求级 `disabled`，把持续模式说明放在请求前部。在可确认前缀的连续主会话请求里，标准与稳定模式都原位重放预算和时间项；同一步重试复用相同提示，快速步骤不重复追加。上一轮未完成、中间有普通档主请求、会话关闭或历史不再匹配时，不继承旧时间项。动态提示不会进入聊天历史，真实的时钟调用和结果照常保留。旧版专用路由及无法确认前缀时仍使用单条尾部提示。
- 持续模式说明参考 Codex 0.180 为 gpt-6.3-astra 提供的 Persistent 工作方式改写，不复制官方原文，也不要求 DSH 没有的工具或消息通道。模型需对已启动的工作负责到底：明确结果要按验收条件核对，开放式任务要检查首个可行答案的弱点并尝试有希望的替代方案；状态没有变化不等于完成，监控留在当前回合，不另建定时任务。回答插话后恢复未完成请求，等待和压缩后复核目标、已验证进展、停止条件和下一次检查。
- 每轮在用户消息前给出预算：完成前自问若用户说「继续」下一步该做什么，执行最有价值的剩余步骤并检查结果，只要还有能实质改进或验证的工作就继续；不做无关改动，也不为凑满时间空等。用户范围、审批、更短期限和停止请求优先。
- 滚动预算和当前时间以 `YYYY-MM-DD HH:MM:SS UTC` 显示，与官方提示一致；固定时限及其对应的截止时间保留毫秒，避免短时限被显示精度吞掉。时钟工具结果和恢复记录始终使用精确值。预算位于发起用户消息之前，当前时间位于输入末尾；无法确认发起位置时沿用单条尾部提示。
- 临近固定时限时提醒模型交代进度和未完成项。到期后不会为生成总结额外发起请求。
- 侧聊和 TUI 的 `/btw` 继承持续档时，请求优先使用提供方配置的有效普通档。子代理、标题和压缩请求继承持续档时优先使用 `medium`。没有 `medium` 时使用可用的标准普通档。上述请求不携带主会话时钟。明确选择的普通档保持原样。
- DSH 使用范围外的其他 pi-ai 模型压缩上下文时，插件按名称和说明识别从主会话继承的时钟工具，移除这些工具的声明和增删记录。实际调用及结果仍保留在历史中。
- `clock_curr_time` 返回 UTC 和当前截止时间。`clock_sleep` 接受 1 至 43,200,000 毫秒的整数 `duration_ms`，返回唤醒原因、耗时、UTC 和截止时间。新输入会唤醒等待，同一条排到下一轮的消息只唤醒一次。明确停止会取消本轮。工具受宿主权限控制。自定义 `toolPrefix` 会替换工具名中的 `clock`。
- 在提供方设置中删除正在等待的模型时，该模型的等待会立即结束。请选用可用模型后继续。其他仍可用的模型保留原来的等待和截止时间。
- 每轮初始预算为 24 小时。经过 12 小时后的下一步重新获得 24 小时，任何续期都受固定时限约束。用户的更短期限和停止请求优先。持续模式可能产生多次计费请求，不会在后台定时启动任务。
- `/astra` 查看本轮状态。进程异常退出后，重新打开原会话并选择原来的持续档，执行 `/astra recover`。插件通过 DSH 日志中的回合、步骤时间和模型选择重建预算，用一条明确的继续请求接续最近标记为 `interrupted` 的任务，无需曾经调用时钟。只有该轮请求头能确认中断步骤使用持续档时才允许恢复。恢复不会重放等待。新任务、已完成的回合、手动停止、普通错误和继承的分叉历史不能借此恢复。
- 查询中断状态时从日志末尾按每页最多 256 条事件读取，找到当前轮次的起点就停止。只有缺少模型 ID 的旧版恢复通知需要再核对前一轮。
- 同一轮内切换提供方或模型会重建滚动预算，固定上限保持不变。例如从 Astra 恢复后改用 Astra Fast，又发生意外中断，请选择最后实际发送请求的 Astra Fast 持续档恢复。
- 升级前已通过旧版专用路由恢复过的任务，如果再次中断，请保留原有的旧路由提供方和模型，直到恢复完成。0.2 的通知无法单独证明当时的 `medium` 是持续档。新版会在实际使用持续档时记录路由类型。

### 停用与验证

停用前先在会话切回普通档，然后在插件详情页关闭组件。旧版升级用户请先阅读上面的依赖说明。持续模式依赖 pi-ai 适配器内部注册表；升级到声明范围之外的 DSH 版本前须重新验证，不能仅放宽版本限制。

在仓库根目录执行 `node --test packages/task-clock/tests/*.test.mjs`。安装 npm 版 DSH 后还可运行 `node scripts/verify-astra-profile.mjs <DSH包目录>`，例如 `node scripts/verify-astra-profile.mjs "$(npm root -g)/@deepseek-ai/dsh"`。可选的第二个参数是要验证的已安装时钟包目录。设置 `DSH_TEST_ASTRA_CONFIGURATION_UPDATE=1` 后运行同一命令，可验证稳定前缀模式。检查在临时 profile 中启动两个进程，使用本地 Responses 测试服务，覆盖普通档位、连续回合的请求前缀、时钟、插话、停止、工具白名单、权限拒绝、辅助调用和跨进程恢复。断流测试还会检查取消、禁用和耗尽重试时的请求次数，以及失败响应里的工具是否被执行。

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
