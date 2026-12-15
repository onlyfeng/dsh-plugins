# 任务时钟与可中断等待

为一个明确指定的提供方和模型组合提供 UTC 读时与可中断等待工具。默认关闭。在当前 profile 的 `cordis.patch.yml` 中替换以下示例值并重启 DSH。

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

`toolPrefix` 可省略。为了避免与其他工具重名，可使用以小写字母开头、包含小写字母、数字和下划线的前缀，最多 40 个字符。该插件只在运行中的 DSH 会话内生效。关闭宿主后状态不保留，工具无法延长宿主自身的运行时限。
