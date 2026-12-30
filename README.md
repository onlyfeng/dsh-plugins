# onlyfeng 的 DSH 插件

在 DeepSeek Harness 的「插件 → 发现」中添加[插件索引](https://onlyfeng.github.io/dsh-plugins/market.json)，选择插件和版本。安装确认框会显示 GitHub 仓库、完整提交和包目录。

| 插件 | 包名 |
| --- | --- |
| GitLab 合并请求评审 | `@onlyfeng/dsh-forge-gitlab` |
| GitLab 项目合并请求选择器 | `@onlyfeng/dsh-forge-gitlab-project` |
| Open Code Review 团队审查任务 | `@onlyfeng/dsh-ocr-team` |
| Agent 团队协作与任务交接 | `@onlyfeng/dsh-team-coop` |
| 网页搜索网关 | `@onlyfeng/dsh-web-search-gateway` |
| [图像生成](packages/image-generate) | `@onlyfeng/dsh-image-generate` |
| [Persistent 持续模式与任务时钟](packages/task-clock) | `@onlyfeng/dsh-task-clock` |
| [会话请求头](packages/session-header) | `@onlyfeng/dsh-session-header` |

已有旧版网页搜索网关的用户可按[迁移说明](packages/web-search-gateway/README.md#从旧包升级)切换。GitLab 评审插件的稳定版本提供只读能力，候选版的讨论写入需要按主机启用。

## DSH 版本兼容性

Desktop 和 CLI 可以使用不同的宿主版本，请按宿主使用独立的 profile。下表列出市场版本。0.3 线请使用旧版，当前工作区源码声明 DSH `>=0.4.0-rc.1 <=0.4.0`。

| 插件 | 旧线稳定版（`latest`） | 适用于 DSH 0.4.0 发布线（`next`） |
| --- | --- | --- |
| GitLab 合并请求评审 | `0.1.5` | `0.2.0-rc.7` |
| GitLab 项目选择器 | `0.1.4` | `0.1.5-dsh04.2` |
| OCR 团队导入 | `0.1.4` | `0.1.5-dsh04.2` |
| 团队协作 | `0.1.4` | `0.1.5-dsh04.2` |
| 图像生成 | `0.1.1` | `0.1.2-dsh04.2` |
| 网页搜索网关 | `0.2.4` | `0.2.5-dsh04.2` |
| 会话请求头 | `0.1.1` | `0.1.2-dsh04.2` |
| [任务时钟](packages/task-clock/README.md#升级和手动部署) | `0.6.3` | `0.6.4-dsh04.4` |

这八个候选通过本仓库的 DSH 插件市场分发，不在 npm 发布。使用受支持的 DSH 0.4.0 版本时，请打开对应插件的版本列表，手动选择上表的 `next` 版本；不要直接安装旧线 `latest`。已实测 `0.4.0-rc.1` 和 `0.4.0-rc.2`。范围允许该版本线后续 RC 和 `0.4.0`，不包含早期 alpha、`0.4.1` 及之后；允许安装不等于尚未发布的宿主已验证。

旧线的 GitLab 评审候选 `0.2.0-rc.5` 仍可在版本列表中手动选择。下表是旧线兼容范围，具体以所选版本的 `engines.dsh` 为准。

| 插件 | DSH 0.3 的安装范围 | 兼容性考虑 |
| --- | --- | --- |
| 两个 GitLab 插件、OCR 团队导入、团队协作、网页搜索 | `>=0.3.0-rc.1 <0.4.0-0` | 保留各自对 0.2 的支持，另已验证 `0.2.2-rc.5` 和 `0.3.0-rc.1`。 |
| 会话请求头 | `>=0.3.0-rc.2 <0.4.0-0` | 保留原最低版本。 |
| 图像生成、任务时钟 | `>=0.3.0-rc.2 <=0.3.0` | 图像插件需同时满足 npm 工具包对预发布版的匹配规则，持续模式会访问 pi-ai 适配器内部注册表。进入 0.3.1 前需复验。 |

范围表示允许安装的版本，后续版本仍需实测。DSH 优先检查 `engines.dsh`，比较时包含预发布版本。上限 `<0.4.0-0` 排除 0.4 的所有预发布版。新版本若改变插件使用的接口，应收紧受影响包的范围并补充回归测试。

- 图像生成、任务时钟和会话请求头安装后默认关闭。DSH `0.3.0-rc.3` 的聊天模式只允许网页搜索和抓取工具。需要图像或时钟工具时请选择允许该工具的预设，例如标准模式。

- DSH 0.3 的「变更请求与工作树」已内置 GitLab。仅使用项目 MR 选择器时可直接搭配内置提供方。需要本仓库的主机白名单和讨论写入控制时，按[提供方切换说明](packages/forge-gitlab/README.md#在-desktop-中使用)操作。
- `team-coop` 按当前会话和角色提供工具。已有会话切换预设后，新一轮工具列表会随之变化。
- [Persistent 持续模式与任务时钟](packages/task-clock) 为兼容的 GPT-6.3 Astra 和 Astra Fast Responses 路由添加 `Persistent` 档，支持任务计时、可中断等待和意外中断后的手动恢复。从 `0.5.0` 起可用 `/persistent` 单独切换当前会话，再次执行恢复普通档。可在插件页限定提供方和模型。其他模型可单独配置通用时钟。在市场搜索 `gpt-6.3-astra` 或「持续模式」即可找到。
- 搜索网关保留原配置。

### 本机兼容性验证

使用 npm 版 DSH 的包目录和相应 profile 的 `node_modules`。脚本在临时目录中启动实际 CLI，只使用合成数据和回环端口，无需登录或提供密钥。

```sh
pnpm install --frozen-lockfile
pnpm test
node scripts/verify-dsh-profile.mjs "$DSH_04_DIR"
node scripts/verify-dsh-profile.mjs "$DSH_04_DIR" --all
node scripts/verify-dsh-profile.mjs "$DSH_03_DIR" "$MODULES_03" --three
node scripts/verify-dsh-profile.mjs "$DSH_03_DIR" "$MODULES_03"
```

- 受支持的 DSH 0.4.0 版本默认验证工作区三个候选，也可传入第二个参数复验实装包。`0.3.0-rc.2` 至 `0.3.0` 加 `--three` 可对照旧版。两者都要求三包齐全且版本与上表一致，验证请求头的目标限制、回环搜索、读取时钟和短暂等待，不加载 GitLab 或团队插件。
- 在受支持的 DSH 0.4.0 版本上显式加 `--all` 才会验证八包，覆盖内置和自定义 GitLab 提供方、合成 MR 列表及会话绑定、团队角色、重复导入和模拟图像服务写入 PNG。该测试不连接真实 GitLab，也不等同于 Desktop 视觉验收。
- 0.3 不加 `--three` 保留原组合验证。请传入旧线安装目录，至少包含两个 GitLab 插件、OCR 团队导入、团队协作和网页搜索。另检查已安装且在支持范围内的可选插件：从 `0.3.0-rc.2` 起检查会话请求头，图像生成和任务时钟仅测到 `0.3.0`。同时验证团队角色、重复导入、GitLab 提供方选择和从 `0.3.0-rc.3` 起的聊天工具限制。

CI 使用 `0.3.0-rc.3` 复验旧线八包和三包、用 `0.4.0-rc.1`、`0.4.0-rc.2` 及声明范围内最新 npm 版本复验当前工作区三包和八包。回环搜索检查查询和服务端搜索工具确实发出，并确认搜索请求不被附加会话头。

时钟专项测试默认使用当前源码；测试旧线时请显式运行 `node scripts/verify-astra-profile.mjs "$DSH_03_DIR" "$MODULES_03/@onlyfeng/dsh-task-clock"`。

在任务时钟支持的 DSH 上还可运行 `node scripts/verify-astra-profile.mjs "$(npm root -g)/@deepseek-ai/dsh"`。该脚本通过本地 Responses 服务检查档位、工具权限、插话、停止和跨进程恢复。

**验证切档前缀**：设置环境变量 `DSH_TEST_ASTRA_CONFIGURATION_UPDATE=1` 后重跑上面的时钟脚本。默认测工作区源码；可将已安装的 `@onlyfeng/dsh-task-clock` 包目录作为第二个参数。对 task-clock 0.6.3 及以上版本，脚本测试显式 Responses 路由；如果宿主自带 Astra 条目，还会单独测试继承路由。两者都只向本机回环服务发包。

- 在同一宿主、同一路由下，用独立会话对照普通续聊、Standard 和 Stable。短历史和额外含 64 KiB 合成助手回复的长历史均先用 `high` 预热。以普通续聊为基准，检查 Stable 完整保留本轮用户消息之前的历史、顶层工具和推理设置，再依次插入 `configuration_update`、`additional_tools` 和本轮用户消息。Standard 在顶层切到 `disabled`，将指令加入开头的 developer 消息；继承路由可能在开头用 `additional_tools` 声明工具，这不等于 Stable 在本轮边界新增工具。Stable 把指令放在本轮用户消息之后。
- `warm -> first` 和 `first -> tool step` 分别比较预热到首包、首包到工具续步。分子是从头连续相同的完整 `input` 项数及其 JSON 的 UTF-8 字节数，分母是前一包全部 `input` 项的对应数量。`0` 只表示首项不同，并不表示历史丢失或缓存未命中。`pre-user` 另含预热后收到的助手回复。
- `key/retention/options` 只比较同一会话内 `prompt_cache_key`、`prompt_cache_retention`、`prompt_cache_options` 的存在性和值，不打印键值。`omitted` 表示未发送，不能推断缓存时长。另测同一步重试、历史改写及撤权后的回退。

本机模拟网关只验证发包，不测缓存收益。评估真实线路时，先确认网关实际采用切档；按相同模型、缓存键策略、历史长度和预热条件配对测试，隔离两组缓存并交替执行顺序。按实际协议区分回退，分开统计切档首包和后续步骤的输入 token、`cached_tokens` 和实付费用。缺失值记为未知，不当作零。

## 发布约定

- 公开包使用 `@onlyfeng/dsh-<功能名>`。市场标题提供中英文，作者为 `onlyfeng`。
- 日常安装使用市场中的 Git 版本。源码链接用于开发，本地包归档用于测试。站点配置和凭据保存在使用者的环境。
- 每个包的每个 SemVer 版本对应一个固定的 Git 提交和包目录。候选版本可递增为 `rc.2` 等，稳定版本用 `latest` 标记。
- 发布新版本时，先提交源码和包版本，再把提交号追加到[发布清单](scripts/market-releases.json)，更新推荐版本并运行 `pnpm run market:build`。评审通过后采用保留源提交的合并方式，确保市场的 Git 安装地址持续可用。
- 运行 `pnpm test` 和 `pnpm run market:check` 校验插件和索引。修改开发代码或测试时，可以继续保留已发布版本的提交号。

### 发布内容检查

`node scripts/check-public-content.mjs` 检查 Git 暂存区的文本和路径，也会检查扫描器本身。公开 CI 使用通用规则。维护者可从已审查的扫描器版本执行以下命令，在本机核对候选提交及其补丁：

```sh
node scripts/check-public-content.mjs --repo <候选检出根目录> --ref <最终提交完整SHA> --base <基线完整SHA> --policy <仓库外策略文件>
```

策略采用 JSON 对象。`forbiddenTerms` 填写站点专用字面词，`allowedEmails` 填写获准公开的完整邮箱地址。策略文件由维护者保存在仓库外的私有目录。`--base` 会检查每个新增提交的署名、说明和补丁，其中包括删除行。检查命中时只显示条目序号、行号与规则类别。原始站点材料、PR 标题和正文由维护者在私有预审时核对。

### 私有预审与正式发布

1. 在私有预审仓库提交 PR。维护者核对最终差异、提交说明和作者信息中的敏感内容，处理 Codex 反馈，确认同一提交的审查与 CI 通过。
2. 从正式仓库的 `main` 建立发布分支，按预审清单移入已核准的最终文件。比对文件内容并检查正式 PR 的全部补丁。若补丁删除的旧行已含敏感信息，应先在私有环境评估公开补丁的暴露范围。新包版本按上面的发布约定登记正式仓库可达的源码提交。
3. 正式 PR 的最终提交通过 CI 和审核后合并。仅正式仓库的 `main` 可以通过工作流部署市场站点。发布后核对线上索引，再将正式 `main` 的提交快进同步到私有预审仓库的 `public-main` 分支，供下一次发布比对。
