# 端侧本地播客 ASR（TinyASR）与本地神经语音 TTS（NeuTTS Mini 1）指南

本指南详细介绍 Papr 桌面端的两大离线端侧语音子系统（同步基准提交 `941a59f`，涵盖 PR #302、#303、#304、#305）：
1. **TinyASR 进程内本地播客语音转写（ASR）**（`crates/papr-core/src/podcast_asr_tinyasr.rs`、`crates/papr-core/src/podcast_asr.rs`、`src-tauri/src/tinyasr_commands.rs`、`src/components/TinyAsrSettingsPanel.tsx`）
2. **NeuTTS Mini 1 零遥测本地神经语音合成（TTS）**（`crates/papr-core/src/local_tts.rs`、`src-tauri/src/local_tts_commands.rs`、`src/components/LocalTtsSettingsPanel.tsx`、`.github/workflows/build-neutts-sidecar.yml`）

> 如需了解定时 AI 简报调度、6 平台原生 IM 推送、云端 Cloud TTS（`openai_compat` / `fish_audio` 拆分）以及播客离线缓存，请参阅 [`docs/guides/briefing-and-audio.md`](briefing-and-audio.md)。

---

## 1. 架构总览与目录布局

Papr 根据两套开源语音引擎的运行特性采用不同的集成架构：

| 维度 | TinyASR（本地播客 ASR） | NeuTTS Mini 1（本地神经 TTS） |
| --- | --- | --- |
| **执行架构** | **进程内嵌入**（PR #304 已移除早期 `tinyasr-cli` Sidecar，在 `papr-core` 中直接嵌入 `dkaraush/tinyasr` crate 并于阻塞工作线程运行） | **独立零遥测 Sidecar**（由 `AmintaCCCP/papr` Release 标签 `neutts-v1` 分发预编译二进制，按需子进程调用） |
| **资产存储目录** | `<models_dir>/asr/tinyasr/` | `<models_dir>/tts/neutts/`（或用户指定的离线目录 `local_tts_custom_model_dir`） |
| **音频格式 / 预算** | 自动重采样至 `16 kHz` 单声道输入，词级输出聚合为句级 `PodcastTranscriptCue` | 原生 **`24 kHz` 单声道 WAV**（`NEUTTS_SAMPLE_RATE = 24_000`）；单次合成加权字符预算 `NEUTTS_MAX_WEIGHTED_CHARS = 220`（CJK 权重 2、拉丁权重 1） |
| **网络与隐私** | 仅按需下载模型包时联网；转写 100% 本机离线，支持自定义镜像 | 零遥测编译与运行；权重支持 Hugging Face 镜像或完全离线自定义目录加载 |

### 端侧双子系统架构与数据流（Mermaid）

```mermaid
flowchart TB
    subgraph Storage["本地模型存储目录（<models_dir>）"]
        ASRDIR["<models_dir>/asr/tinyasr/<br/>silero_vad.onnx · tinylid.bin · *.tzf"]
        TTSDIR["<models_dir>/tts/neutts/<br/>neutts sidecar · backbone/decoder GGUF<br/>SHA256SUMS · voices/*.mtv · 可选 ja_dict"]
        CUSTOMDIR["可选离线目录<br/>local_tts_custom_model_dir"]
    end

    subgraph TinyASR["子系统 A：TinyASR 进程内播客转写（podcast_asr_tinyasr.rs）"]
        AUI["TinyAsrSettingsPanel / PodcastTranscriptView<br/>podcast_asr_local_engine = tinyasr | whisper"] --> ADL["download_tinyasr_pack<br/>按需下载 .gz 资产包（≤ 200 MiB）<br/>串行锁 TINYASR_ASSET_LOCK"]
        ADL --> ASRDIR
        POD["播客音频（16 kHz 单声道）"] --> AWORK["papr-core 阻塞工作线程<br/>tinyasr::Models / Transcription / lid::Model"]
        ASRDIR --> AWORK
        AWORK --> CUES["输出句级 PodcastTranscriptCue<br/>支持 cancel_podcast_asr 随时取消"]
    end

    subgraph NeuTTS["子系统 B：NeuTTS Mini 1 本地神经语音（local_tts.rs）"]
        TUI["LocalTtsSettingsPanel<br/>local_tts_voice（22 套音色）<br/>写保护 local_tts_hf_token（仅返 hasHfToken）"] --> TDL["按需下载（Policy::limited(10) 跟随 302）<br/>1. Sidecar: AmintaCCCP/papr@neutts-v1<br/>2. GGUF: neuphonic/neutts-mini-1@0d00c58...<br/>3. SHA256SUMS 完整性校验 + 可选 ja_dict"]
        TDL --> TTSDIR
        TXT["简报 / 文章分段文本<br/>单段 ≤ 220 加权字符"] --> SUB["neutts Sidecar 子进程<br/>强制 NEUTTS_TELEMETRY=0 & DO_NOT_TRACK=1"]
        TTSDIR --> SUB
        CUSTOMDIR -.->|"离线加载（免 HF Token）"| SUB
        SUB --> WAV["24 kHz 单声道 WAV<br/>供实时朗读或重采样拼接简报 WAV"]
    end
```

---

## 2. TinyASR 进程内本地播客 ASR

PR #304 将早期独立 `tinyasr-cli` Sidecar 架构简化为**进程内直接嵌入 `tinyasr` crate**（`crates/papr-core/src/podcast_asr_tinyasr.rs`），省去外部可执行文件下载与进程通信开销，在后台阻塞工作线程中运行 `tinyasr::Models`、`tinyasr::Transcription` 与可选语言识别 `tinyasr::lid::Model`，并将词级时间戳聚合为句级 `PodcastTranscriptCue`。

### 2.1 8 个按需下载资产包清单（`TINYASR_PACKS`）

所有资产包以 `.gz` 压缩格式按需下载并解压至 `<models_dir>/asr/tinyasr/`，由 `TINYASR_ASSET_LOCK` 串行化安装防止竞态（单包上限 `MAX_PACK_DOWNLOAD_BYTES = 200 MiB`）：

| 包 ID（`id`） | 类型（`kind`） | 远端文件名（`remote_file`） | 本地文件名（`local_file`） | 覆盖语言（`languages`） | 预估体积（MB） |
| --- | --- | --- | --- | --- | --- |
| **`vad`** | `core`（必需） | `silero_vad.onnx.gz` | `silero_vad.onnx` | 语音活动检测（通用核心） | `1.9` |
| **`lid`** | `core`（可选） | `tinylid.bin.gz` | `tinylid.bin` | 自动语种识别（`auto` 模式推荐） | `3.7` |
| **`zh`** | `language` | `zh.tzf.gz` | `zh.tzf` | 中文（`zh`） | `36.0` |
| **`en-es-it-pt`** | `language` | `en-es-it-pt.tzf.gz` | `en-es-it-pt.tzf` | 英语 / 西班牙语 / 意大利语 / 葡萄牙语（`en`、`es`、`it`、`pt`） | `31.0` |
| **`ja`** | `language` | `ja.tzf.gz` | `ja.tzf` | 日语（`ja`） | `37.0` |
| **`ko`** | `language` | `ko.tzf.gz` | `ko.tzf` | 韩语（`ko`） | `37.0` |
| **`fr-de`** | `language` | `fr-de.tzf.gz` | `fr-de.tzf` | 法语 / 德语（`fr`、`de`） | `31.0` |
| **`ru-be-uk-bg-mk-sr`** | `language` | `ru-be-uk-bg-mk-sr.tzf.gz` | `ru-be-uk-bg-mk-sr.tzf` | 俄 / 白俄 / 乌 / 保 / 马其顿 / 塞尔维亚语 | `34.0` |

- **默认源与镜像支持**：默认下载地址为 `https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models`（常量 `DEFAULT_MODELS_BASE_URL`），可在设置中配置自定义镜像基地址以适配受限网络环境。

### 2.2 引擎切换与 Tauri IPC 命令

- **引擎切换设置键**：SQLite `settings` 表键 **`podcast_asr_local_engine`**（`crates/papr-core/src/podcast_asr.rs`）用于在本地 TinyASR 与 Whisper 等本地引擎之间切换；前端 `src/components/TinyAsrSettingsPanel.tsx` 提供资产包安装/卸载管理，`src/components/PodcastTranscriptView.tsx` 在未安装必需包或使用其他引擎时提供清晰的一键切换与引导提示。
- **3 个 TinyASR 专属 IPC 命令（`src-tauri/src/tinyasr_commands.rs`）与取消命令**：

| IPC 命令名 | 职责 |
| --- | --- |
| **`get_tinyasr_status`** | 返回 `TinyAsrStatus`（`embedded`、`vadInstalled`、`modelsDir`、`totalSizeBytes` 及全部 8 个资产包安装状态与体积） |
| **`download_tinyasr_pack`** | 按 `pack_id` 流式下载并解压对应 `.gz` 资产包，通过 Tauri Channel 实时回报进度 |
| **`delete_tinyasr_pack`** | 删除指定已安装的本地资产包文件并回收磁盘空间 |
| **`cancel_podcast_asr`** | 中断正在进行的播客本地/云端转写任务 |

---

## 3. NeuTTS Mini 1 零遥测本地神经 TTS

NeuTTS Mini 1 为 Papr 提供自然、富有表现力的离线语音合成能力，既可用于阅读器实时逐句朗读，也可参与 AI 简报 WAV 导出（在 `tts_mode = auto` 时位于 `Cloud -> Local -> Os` 的第二优先级，在 `tts_mode = local` 时强制使用）。

### 3.1 零遥测 Sidecar 构建与运行护栏

- **预编译分发**：Sidecar 二进制由仓库 `AmintaCCCP/papr` 的 GitHub Release 标签 **`neutts-v1`**（`NEUTTS_SIDECAR_REPO` / `NEUTTS_SIDECAR_TAG`）按平台提供。
- **编译期零遥测注入与二进制扫描**：工作流 `.github/workflows/build-neutts-sidecar.yml` 在编译阶段显式注入 **`-DNEUTTS_TELEMETRY_DEFAULT=-1`**，并在打包前执行二进制扫描验证确认未开启遥测。
- **运行期强制环境变量**：`crates/papr-core/src/local_tts.rs` 每次拉起 `neutts` 子进程时均固定注入 **`NEUTTS_TELEMETRY=0`** 与 **`DO_NOT_TRACK=1`**，且永不传递 `--show-telemetry` 参数。

### 3.2 权重来源、SHA256SUMS 校验、HTTP 302 重定向与离线目录

- **固定版本门控权重**：模型权重来自 Hugging Face 门控仓库 **`neuphonic/neutts-mini-1`**（`NEUTTS_HF_REPO`），固定锁定提交 **`0d00c58515ae2063ef41a9781a64005a0bab6ed0`**（`NEUTTS_HF_COMMIT`）以保证可复现性，包含：
  - `neutts-backbone-q8_0.gguf`（`NEUTTS_BACKBONE_FILE`）
  - `neutts-decoder-q8_0.gguf`（`NEUTTS_DECODER_FILE`）
  - `SHA256SUMS`（`NEUTTS_SHA256SUMS_FILE`）：下载后强制逐文件校验 SHA-256 摘要，校验失败立即中止并清理残片。
  - 可选日语词典 **`ja_dict`**（约 **107 MB**）：仅在使用日语声线（`haruka` / `kenji`）时按需下载。
- **下载重定向支持**：`build_local_tts_download_client` 配置了 **`reqwest::redirect::Policy::limited(10)`**，可顺畅跟随 GitHub Releases 与 Hugging Face CDN 的 HTTP `302` 重定向，并尊重全局 `net_proxy` 设置。
- **写保护 Token、自定义镜像与完全离线模式**：

| 设置键 | 安全与行为说明 |
| --- | --- |
| **`local_tts_voice`** | 当前选中的内置 `.mtv` 音色 ID（22 套之一） |
| **`local_tts_hf_token`** | **写保护**：访问门控仓库 `neuphonic/neutts-mini-1` 所需的 Hugging Face Token；后端永不将明文 Token 序列化回前端（仅返回布尔值 `hasHfToken`），在 `Debug` 与日志中自动脱敏 |
| **`local_tts_hf_endpoint`** | 自定义 Hugging Face 镜像地址（默认 `https://huggingface.co`，支持局域网或自定义镜像） |
| **`local_tts_custom_model_dir`** | **离线自定义模型目录**：指向预先准备好的本机模型目录，**无需填写 HF Token 或联网下载**即可直接加载权重 |

### 3.3 22 套内置跨语言音色清单（`LOCAL_TTS_VOICES`）

内置 22 套 `.mtv` 音色横跨 9 种语言，每套音色配套与上游 `voices/voices.json` 严格一致的参考文本（`ref_text`）：

| 语言代码 | 数量 | 音色 ID（名称） | 特殊依赖 |
| --- | --- | --- | --- |
| **`zh`**（中文） | 3 | `wei`（Wei）、`mei`（Mei）、`hao`（Hao） | 无 |
| **`en`**（英语） | 2 | `amelia`（Amelia）、`oscar`（Oscar） | 无 |
| **`ja`**（日语） | 2 | `haruka`（Haruka）、`kenji`（Kenji） | **需要 `ja_dict`**（`requires_ja_dict = true`） |
| **`ko`**（韩语） | 2 | `minji`（Minji）、`junho`（Junho） | 无 |
| **`fr`**（法语） | 3 | `camille`（Camille）、`chloe`（Chloe）、`louis`（Louis） | 无 |
| **`de`**（德语） | 3 | `jonas`（Jonas）、`lena`（Lena）、`felix`（Felix） | 无 |
| **`es`**（西班牙语） | 3 | `lucia`（Lucia）、`carmen`（Carmen）、`diego`（Diego） | 无 |
| **`it`**（意大利语） | 2 | `giulia`（Giulia）、`marco`（Marco） | 无 |
| **`pt`**（葡萄牙语） | 2 | `rafael`（Rafael）、`beatriz`（Beatriz） | 无 |

### 3.4 10 个 NeuTTS Tauri IPC 命令速查表（`src-tauri/src/local_tts_commands.rs`）

桌面端 `src/components/LocalTtsSettingsPanel.tsx` 通过以下 10 个 IPC 命令完成运行时、权重、日语词典、离线目录与音色试听的全流程管理：

| IPC 命令名 | 核心职责 |
| --- | --- |
| **`get_local_tts_status`** | 查询 Sidecar 运行时、GGUF 权重、日语词典 `ja_dict` 安装状态、目录路径与总占用体积 |
| **`get_local_tts_config`** | 读取本地 TTS 配置（返回 `voice`、`hasHfToken`、`hfEndpoint`、`customModelDir`，永不回传明文 Token） |
| **`save_local_tts_config`** | 保存音色、写保护 HF Token、自定义镜像或离线模型目录 |
| **`pick_local_tts_model_dir`** | 唤起系统原生目录选择器挑选本地离线模型目录 |
| **`download_local_tts_runtime`** | 从 `AmintaCCCP/papr@neutts-v1` 下载并解压对应平台的零遥测 Sidecar |
| **`download_local_tts_models`** | 从 `neuphonic/neutts-mini-1` 固定提交下载 Backbone/Decoder GGUF 权重并校验 `SHA256SUMS` |
| **`download_local_tts_ja_dict`** | 按需下载约 107 MB 的日语词典 `ja_dict` |
| **`cancel_local_tts_download`** | 按 `run_id` 取消正在进行的运行时、权重或词典下载任务 |
| **`delete_local_tts_assets`** | 按范围清理已下载的 Sidecar、权重或词典资产以释放磁盘空间 |
| **`test_local_tts_voice`** | 使用选定音色合成短试听片段，快速验证本地推理链路与音色效果 |

---

## 4. 常见错误与故障排查表

| 现象 / 报错 | 原因分析 | 排查与解决方法 |
| --- | --- | --- |
| 下载 NeuTTS 模型权重报 `HTTP 401 / 403` | `neuphonic/neutts-mini-1` 为门控仓库，账号尚未同意模型协议或 HF Token 无读取权限 | 登录 Hugging Face 在 `neuphonic/neutts-mini-1` 页面点击同意访问条款，生成带 `read` 权限的 Token 填入 `local_tts_hf_token`；或改用离线目录 `local_tts_custom_model_dir` |
| 下载 Sidecar 报 `HTTP 404` 或超时 | 目标平台资产尚未发布到 `neutts-v1` 标签、网络无法直连 GitHub/HF 或代理配置有误 | 检查网络代理设置（`net_proxy`）与 `local_tts_hf_endpoint` 自定义镜像；确认下载客户端已自动跟随 302 重定向 |
| 模型下载完成后报 `SHA256SUMS` 校验失败 | 镜像缓存文件不完整、网络中断或代理改写了响应体 | 清除缓存后重新触发 `download_local_tts_models`，或切换官方/可靠镜像重试；若使用离线目录，请核对文件与提交 `0d00c58515ae2063ef41a9781a64005a0bab6ed0` 一致 |
| 切换日语声线（`haruka` / `kenji`）时合成失败或提示缺少词典 | 日语声线声明了 `requires_ja_dict = true`，但尚未安装 `ja_dict` | 在 `LocalTtsSettingsPanel` 点击下载日语词典（`download_local_tts_ja_dict`，约 107 MB）后重试 |
| 启用 TinyASR 转写播客时提示缺少核心包 | 必需的语音活动检测核心包 **`vad`**（`silero_vad.onnx`）或对应语种 `.tzf` 包尚未安装 | 打开「设置 → AI → 本地播客转写（TinyASR）」，先安装 **`vad`** 与目标语言包（自动识别语种建议一并安装 **`lid`**） |
| 播客单集页面提示当前使用其他本地引擎 | `podcast_asr_local_engine` 尚未切换至 `tinyasr` | 点击 `PodcastTranscriptView` 中的引擎切换引导，或在设置中将本地转写引擎切换为 `tinyasr` |
| 长文本合成耗时偏长或怀疑被截断 | 单次 `neutts` 调用受 `NEUTTS_MAX_WEIGHTED_CHARS = 220` 加权字符分段预算保护（避免超出模型 30 秒单次合成上限） | 属预期自动分句拼接行为；系统会自动分段合成并以 `120ms` 间隔自然拼接 |
