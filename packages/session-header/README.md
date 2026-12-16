# 会话请求头

仅在网关支持会话路由时启用。插件通过 DSH 的 `llm-pi-ai/request-headers` 事件给推理请求补充 `x-session-id`。网关可据此将同一会话交给同一个后端，实际路由和前缀缓存效果由网关决定。

支持 DSH `>=0.3.0-rc.2 <0.4.0-0`。插件默认关闭。在目标 profile 的 `cordis.patch.yml` 中覆盖同名行，将下方示例替换成你信任的提供方和模型的实际 HTTPS 基地址。

```yaml
- id: session-header
  disabled: false
  config:
    targets:
      - provider: example
        baseURL: https://models.example.test/api
```

提供方与地址需成对匹配，地址包含端口和路径，末尾的单个斜杠可省略。地址不能带用户信息、查询参数或片段。已有的同名头、没有会话 ID 的调用、非匹配目标均保持原样。只发送长度 1 到 256 的可见 ASCII 标识，插件不记录请求，也不读取消息正文。

启用后，目标服务可以关联同一会话的多次请求。请只配置你信任的服务，也要确认服务的重定向和日志策略。将 `disabled` 设为 `true` 并重启即可停用。
