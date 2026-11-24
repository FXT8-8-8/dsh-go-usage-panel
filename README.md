# dsh-go-usage-panel · 用量

dsh-go 手机端「用量」合并面板：把 App 自带的「用量」弹层和三方「用量与费用」插件合成一个界面，挂在输入框上方的胶囊上，点一下即开。

- npm：`dsh-go-usage-panel`
- GitHub：<https://github.com/FXT8-8-8/dsh-go-usage-panel>

## 装完之后

输入框上方会多一个「用量」胶囊，点它直接打开合并面板。面板从上到下：

- 本会话估算（CNY，按峰谷计价）
- 预计下次请求（上下文占用率 + 容量）
- 系统 / 工具 / 消息 分项
- 累计输入 · 输出 · 缓存命中 · 轮次
- 未缓存输入 / 缓存读取 / 缓存写入 / 输出
- 模型 tokens 表
- 高峰/空闲 tokens · 计费请求 · 缓存节省
- 账户余额

面板也出现在「全部功能」和「对话详情 › 插件」里。

## 安装

```sh
dsh plugin --profile web add dsh-go-usage-panel
```

本地开发安装（目录形式）：

```sh
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/local-usage
```

`lib/` 改动后需在 App 的「引擎」页重启引擎。

## 数据口径

- 费用为估算：输入 ¥2 / 缓存读取 ¥0.04 / 输出 ¥8（每百万 tokens）；高峰为北京时间工作日 09–12、14–18，空闲半价。
- 「预计下次请求」与「系统/工具/消息」分项直接读引擎 `tokenMeter` 的 `contextPressure` 和 `contextBreakdown`，与 App 原生用量面板同源。
- 本会话累计按 `session.snapshotEvents()` 折叠，替换/重试另计。
- 余额来自 `deepseekAccount.getBalance`，接口不可达时显示 `—`。

## 开发

```sh
node /root/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load
```

## License

MIT