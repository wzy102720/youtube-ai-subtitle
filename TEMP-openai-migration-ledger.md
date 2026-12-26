# 0.12.5 · OpenAI 字幕翻译升级记录

本次指定使用 [GPT-6.3 Astra](https://developers.openai.com/api/docs/guides/latest-model/gpt-6.3-astra#migrating-from-gpt-62-astra)。桌面、移动端和重试共用的请求路径已更新，播放器样式与进度提示已通过回归测试。DeepSeek 与 Google 的请求以及现有密钥设置保持原样。

| 范围 | 决定与核对项 |
| --- | --- |
| 模型与请求 | `CFG.openaiModel` 改为 `gpt-6.3-astra`。直接使用 Responses API，一次翻译最多 12 条。固定测试句已得到带编号的中文结果。 |
| 延迟与输出 | 保留 `reasoning.effort=low`、4096 输出上限、默认服务层和完整批次返回。逐批验证编号和漏行，保留原有提示词。未做成本或速度对比。 |
| 缓存与重试 | 按模型隔离完整译文和未完成进度。已有 6.2 译文保留，首次切到 6.3 需重新翻译。 |
| 存储与上下文 | 每次发送翻译要求和相邻原文，保留 `store: false`。项目的数据驻留、零数据保留和服务端缓存策略未改动，未核实组织级设置。 |
| 功能边界 | 独立的单轮文本批次无需会话回放、推理历史、阶段标记、摘要、压缩或工具调用。沿用 HTTP 和编号文本解析，无需 WebSocket、流式事件、新输出模式、显式缓存断点或诊断请求。 |
| 验证 | 语法检查和 106 项本地回归测试通过。测试覆盖首次请求、模型缓存隔离、续译、同语种跳过、样式保存、CC 开关和进度清理。 |

## 使用与验证

在油猴菜单中选择「切换引擎 → GPT (OpenAI)」，开启视频 CC。模型由 `youtube-bilingual-subs.user.js` 中的 `CFG.openaiModel` 统一设置。更换字幕字号仅影响本机显示。

- `tests/userscript.test.cjs` 覆盖 Responses 请求参数、分批编号、失败重试、切换模型、字幕样式和静默状态。
- `tests/sentence-translation.test.cjs` 和 `tests/mobile-resume.test.cjs` 覆盖相邻原文、断句、暂停、恢复与进度持久化。`tests/docs.test.cjs` 校验版本、模型和说明。
- 自动化回归使用模拟请求。另以真实请求确认新模型可以返回编号中文译文，并在 macOS Safari 本机适配版验证 YouTube 播放、调节字号、刷新保留设置、语言切换与全屏。移动端仅做自动化模拟。

本次模型升级与字幕样式调整已完成。没有待实施的迁移阶段。
