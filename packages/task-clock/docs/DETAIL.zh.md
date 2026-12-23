在下方「包含的组件」中启用 **Persistent 持续模式与任务时钟**。选择兼容的 Astra 或 Astra Fast 模型，在空闲主会话中输入 `/persistent`，再次输入可切回普通档。也可以直接选择 **Persistent** 档。仅提供 low 和 high 的兼容网关也能使用。

可在本页选择提供方、模型和每轮任务时限。默认自动续期。固定时限包括等待和停机时间，到期后停止后续调度，已经运行的操作可能稍后返回。持续任务可能发起多次计费请求。

支持的 Responses 网关还可启用实验性「稳定前缀」。插件在本轮用户消息前声明切档和可用时钟工具。恢复任务、历史中已有前一轮时钟调用或工具变化时，本轮使用标准协议。[使用、升级与停用说明](https://github.com/onlyfeng/dsh-plugins/tree/main/packages/task-clock#readme)
