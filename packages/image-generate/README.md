# 图像生成

支持 DSH `>=0.3.0-rc.2 <=0.3.0`。宿主和 `@deepseek-ai/dsh-tools` 使用相同版本范围，升级到 0.3.1 前需重新验证预发布版本匹配。安装后默认关闭。在目标 profile 的 `cordis.patch.yml` 中覆盖插件行，重启后可用 `image_generate`。DSH `0.3.0-rc.3` 的聊天模式不提供图像工具，请选用标准模式等允许该工具的预设。只向你信任的图像服务发送绘图提示词和图像参数。

```yaml
- id: tool-image-generate
  disabled: false
  config:
    baseURL: https://images.example.test/api
    apiKeyEnv: IMAGE_SERVICE_KEY
    defaultModel: example-image
    defaultSize: auto
    defaultQuality: auto
    defaultOutputDir: generated-images
    maxImages: 4
    timeoutMs: 180000
```

`apiKeyEnv` 填写凭据引用名。宿主凭据服务优先，其次读取启动环境中的同名变量。请勿把密钥写入配置。HTTPS 根地址可包含服务前缀和可选的 `/v1`，请求发送到 `/v1/images/generations`，禁止跟随重定向。

工具参数包括必填的 `prompt`，以及可选的 `model`、`size`、`quality`、`count`、`outputDir`。服务须以 JSON 返回 `data[].b64_json` 格式的 PNG，响应体上限为 64 MiB。生成的文件使用随机名称，输出目录限定在当前会话工作目录内，不沿符号链接写入。工具结果包含文件路径和字节数，展示图片时请使用宿主提供的展示工具。
