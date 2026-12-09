# 跨平台同步朗读（TTS）部署与调优指南（Android / iOS / Desktop）

本系统针对 GitHub Pages 纯静态托管（零常驻后端）的主观题「一步步讲解」与「AI 老师总评」，在 [`plugins/tts-engine.js`](../plugins/tts-engine.js) 中设计了**双层混合架构（Tier 1 零服务器原生朗读 + Tier 2 可选云端神经语音）**，以确保在苹果、安卓与电脑端都能稳定、同步地朗读每一步讲解。

---

## 一、双层架构说明

| 层级 | 技术方案 | 适用场景 | 费用与部署 |
| --- | --- | --- | --- |
| **Tier 1（默认）** | 浏览器原生 `Web Speech API`（`window.speechSynthesis`）+ 智能中文音色排序 + 65 字长句分片 + 手势解锁看门狗 | 开箱即用，GitHub Pages 零后端直接运行 | **0 元、无需额外配置** |
| **Tier 2（可选增强）** | 轻量 HTTPS 语音代理（如 Cloudflare Worker 调用 Azure / OpenAI TTS）返回 `audio/mpeg`，前端带 LRU 缓存与自动回退 | 需要全平台统一「真人老师感」音色，或解决部分安卓/微信 WebView 无本地中文语音包问题 | 需在 [`core/config.js`](../core/config.js) 中填写 `tts.cloudEndpoint` |

> **自动兜底机制**：即使启用了 Tier 2 云端语音，当设备断网、请求超时（默认 `4500ms`）或代理返回异常时，`AdaptiveTTS` 会自动无缝切回 Tier 1 系统朗读，绝不阻塞学生看讲解。

---

## 二、前端关键同步机制

1. **切步即同步**：点击 `第 1 步`、`第 2 步`、`第 3 步`、`← 上一步`、`下一步 →` 时，会立即终止上一步残留语音，并同步更新当前步骤高亮与朗读内容。
2. **手势解锁保活（iOS / Safari 重点）**：在用户点击步骤按钮、播放按钮或连播按钮时，**在同一个同步点击调用栈内**触发 `speechSynthesis.cancel()` 与 `speechSynthesis.speak()`（不经过异步 `setTimeout` 或 `await`），保留 Safari 的用户手势令牌。
3. **自动朗读被拦截看门狗**：当弹窗刚打开自动尝试朗读第 1 步时，若手机系统/浏览器拦截了非手势自动播放（650ms 内未触发 `onstart`），按钮会高亮为 `👆 点击朗读第 1 步` 提示学生轻触一次即可解锁后续全部同步朗读。
4. **分片停顿与防截断**：[`splitIntoChunks`](../plugins/tts-engine.js) 会先将数学公式/LaTeX（如 `\frac{1}{2}`、`×`、`÷`、`°`）与 Emoji 清洗为自然口语文本，再按句号、感叹号与逗号切分为 `<= 65` 字的短句，避免桌面端 Chrome 15 秒静音卡死和部分安卓机长句截断问题；暂停/继续采用分片级恢复，绕过安卓浏览器 `speechSynthesis.pause()` 失效的已知缺陷。
5. **切换页面自动静音**：监听 `pagehide` 与 `visibilitychange`（切后台/锁屏）以及「封存本题」「切换题目」「关闭弹窗」「退出账号」，自动调用 `AdaptiveTTS.stop()` 防止后台漏音。

---

## 三、分系统部署与使用检查清单

### 1. 苹果系统（iOS / iPadOS Safari、iOS Chrome、macOS）
- **静音拨片与音量**：iOS Safari 的 `Web Speech API` 受机身侧边**静音拨片**（或控制中心静音开关）影响；若画面有高亮但听不到声音，请先关闭静音模式并调高媒体音量。
- **自动播放策略**：iOS 首次打开页面未触碰过屏幕时，弹窗自动播放第 1 步可能被拦截；轻触一次 `👆 点击朗读第 1 步` 或任意步骤按钮后，后续切步与连播即可正常同步。
- **推荐音色下载（免费提升音质）**：
  - iPhone / iPad：`设置 → 辅助功能 → 朗读内容 → 声音 → 中文（普通话）`，建议下载 **Tingting（增强型）** 或 **Siri 声音**。
  - macOS：`系统设置 → 辅助功能 → 朗读内容 → 系统声音`，下载普通话增强型/Siri 语音。
- **iPadOS 识别**：`detectPlatform()` 已通过 `Macintosh` + `maxTouchPoints > 1` 兼容 iPadOS Safari 桌面 UA 模式。

### 2. 安卓系统（Android Chrome / Edge / 国产系统浏览器 / 微信）
- **本地中文语音包**：部分原生或精简版安卓系统未预装中文 TTS 数据包，或默认引擎被设为英文。请引导家长/学生在手机中检查：
  `设置 → 系统（或辅助功能）→ 语言与输入法 / 无障碍 → 文字转语音（TTS）输出`，选择支持中文普通话的引擎（如系统语音引擎、小米/华为/OPPO 自带语音服务或 Google 语音服务）并下载普通话离线语音包。
- **空列表兜底**：部分安卓 WebView 的 `speechSynthesis.getVoices()` 初始返回空数组或延迟加载。[`plugins/tts-engine.js`](../plugins/tts-engine.js) 已内置 `voiceschanged` 监听与延迟重查（300ms / 900ms / 1800ms）；若列表仍为空，系统会自动留空 `utterance.voice` 并仅设 `lang = 'zh-CN'`，交给安卓底层默认中文引擎接管。
- **微信内置浏览器限制**：微信内置 X5/WebView 常禁用 `Web Speech API` 或禁止自动发声。系统检测到 `MicroMessenger` UA 时会在设置面板中提示用户点击右上角「在浏览器打开（Chrome / Edge）」，或部署 Tier 2 云端语音解决微信内发声问题。

### 3. 电脑端（Windows / macOS 桌面浏览器）
- **Windows（最推荐 Microsoft Edge）**：Edge 桌面版内置免费的微软在线神经网络语音（如 `Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)`），音色接近真人老师，引擎已将其权重设为最高优先级。
- **Chrome / Firefox**：可正常调用操作系统本地中文语音（Windows 需在「设置 → 时间和语言 → 语音」中保留中文普通话语音包，如 `Microsoft Huihui` / `Yaoyao`）。

---

## 四、可选升级：接入 Tier 2 云端神经网络语音（全端音色一致）

如果你希望安卓、苹果、微信和电脑端都听到完全一致的「晓晓老师」自然女声，可以部署一个免费的 Cloudflare Worker 作为反向代理（避免在前端暴露第三方语音 Key）：

1. 参考模板 [`docs/cloudflare_tts_worker_example.js`](cloudflare_tts_worker_example.js) 部署到 Cloudflare Workers，并在 Worker 环境变量中配置 `AZURE_SPEECH_KEY`、`AZURE_SPEECH_REGION`（或 `OPENAI_API_KEY`）。
2. 打开 [`core/config.js`](../core/config.js)，修改 `CONFIG.tts.cloudEndpoint`：
   ```js
   tts: {
     enabled: true,
     defaultLang: 'zh-CN',
     defaultRate: 0.95,
     defaultAutoRead: true,
     engineMode: 'auto',
     cloudEndpoint: 'https://your-tts-worker.your-subdomain.workers.dev/tts',
     cloudMethod: 'POST',
     cloudVoice: 'zh-CN-XiaoxiaoNeural',
     cloudTimeoutMs: 4500,
   },
   ```
3. 推送到 GitHub Pages 后，所有在线设备自动切换为云端 MP3 朗读（每片句子自动缓存到内存，重复回听零延迟），离线或超时自动回退至本地 `Web Speech API`。
