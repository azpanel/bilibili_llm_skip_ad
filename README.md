# B 站 AI 广告跳过

Manifest V3 Chrome 扩展：从 B 站视频已有字幕中识别广告/推广时间段，并在播放时自动跳过。

## 安装

1. 打开 Chrome 的 `chrome://extensions`，启用“开发者模式”。
2. 点击“加载已解压的扩展程序”，选择本项目目录。
3. 在扩展详情页点击“扩展程序选项”。
4. 填写 OpenRouter API Key、模型名称（例如 `deepseek/deepseek-chat`）和提示词并保存。

## 配置备份与迁移

在设置页的“导入导出”Tab 左侧“导出备份”卡片中点击“下载 JSON 备份”，下载带日期的 JSON 文件。导出内容以**已保存的设置**为准；页面上未保存的修改不会导出。默认不包含 API Key，勾选“包含 API Key”后可一并迁移密钥，此时会显示明文保存提示，请妥善保管文件，避免公开分享。

在“导入备份”卡片中点击“选择备份文件”并选择本扩展导出的 JSON 文件，检查配置摘要后点击“确认导入并保存”。导入会立即保存并刷新页面设置，无需再次点击“保存设置”；取消不会修改配置。操作结果在对应卡片内显示，窄屏下两张卡片上下排列。文件未提供的配置项保留当前值，未包含或为空的 API Key 也保留当前密钥。导入成功后，页面中未保存的修改会被清除。

新版统一备份（版本 2）包含模型、候选模型、地区回退策略、提示词、识别规则、跳过用户名单、全屏隐藏设置、显示货币，以及全部本地识别历史和每日统计。导出不受历史分页、“仅显示有广告”或统计时间窗口影响，也包含未识别到广告的视频。不包含缓存或播放面板临时状态。API Key 仍默认不导出。

历史恢复与本地记录合并，同一视频保留识别时间较新的记录，时间相同保留本地版本，按时间降序最多保留最新 500 条。空历史或缺少历史字段不会清空本地记录，重复导入不会增加重复记录；完成后会显示新增、更新、重复或较旧、超限移除的数量。跳过用户名单作为设置整体覆盖，不与本地名单合并。仍支持导入旧版（版本 1）配置文件。

备份中的每日统计覆盖全部备份历史，包括视频记录数、广告秒数、Token 数及美元成本，并记录汇总时区。统计快照供查看，恢复后按合并后的历史及当前设备时区重新计算；页面显示货币沿用配置与现有汇率机制。

损坏的文件、无效配置、无效历史记录和不支持的文件版本会在保存前被拒绝；如果存储失败，页面会提示可能有部分数据已保存，请检查后重试。历史恢复与实时识别、删除操作使用同一后台写入队列，避免相互覆盖。

## 使用

打开 `https://www.bilibili.com/video/*` 视频页后，右下角会出现悬浮面板。扩展会获取视频已有的官方/上传者字幕，再调用配置的模型分析广告段。开启“自动跳过”时，播放器进入识别区间会跳转到该段结尾；也可以点击区间手动跳转或“重新分析”。

没有字幕的视频会询问是否使用本机语音识别。确认后，扩展把当前播放器的短期音频地址交给本机服务；音频由 FFmpeg 和 faster-whisper 在本机处理，识别文字随后仍会发送到你配置的 OpenRouter。

每次实际请求 AI 模型前，扩展会访问 `https://openrouter.ai/cdn-cgi/trace` 检测网络出口地区。若 `loc` 为 CN/HK，且所选模型为 OpenAI、Claude 或 Gemini，按内置地区限制规则改用回退模型，默认 `deepseek/deepseek-v4.1-flash-1017`。可在“连接设置”修改回退模型；主模型设置保持不变。长视频每个分片均重新检测，命中分析结果缓存时不重新检测，界面会标注缓存中的历史地区信息。扩展不保存 trace 原文或 IP。

地区检测超时（5 秒）、请求失败或没有有效 `loc` 时，默认继续使用所选模型；也可在设置中选择“使用回退模型”或“停止本次分析”。视频面板显示实际使用的模型、回退或检测失败原因；如果所选模型与回退模型在已知地区均受限，会停止并提示修改设置。

## 本机语音识别

需要 Python 3.10+ 和 FFmpeg（启动脚本可通过 Python 依赖提供）。`StartAudioRecognition.bat` 默认使用 CUDA/FP16，需要支持 CUDA 的 NVIDIA 驱动；首次使用 faster-whisper 可能需要下载模型。

**CPU INT8：双击 `StartAudioRecognitionCPU.bat`**，默认使用 `small` 模型和 8 个 CPU 线程，与上次 benchmark 的 CPU 配置一致。不需要 NVIDIA 驱动，首次安装也不会下载 NVIDIA 专用依赖。可通过 `BILI_TRANSCRIBER_MODEL` 和 `BILI_TRANSCRIBER_CPU_THREADS` 覆盖模型与线程数。CPU、CUDA、NPU 服务均使用 `127.0.0.1:8765`，同时只启动一个即可。

各入口共用 Python 虚拟环境。切换到 CUDA 时，启动脚本会额外检查 NVIDIA cuBLAS、cuDNN 包和 DLL，缺失依赖时自动安装，并在启动前重新校验。

CPU/CUDA 入口启动时会实际解码一段内存中的 WAV，检查 faster-whisper 与 PyAV 的兼容性；失败时自动重新安装依赖。目前限制 `av<19`，因为 faster-whisper 1.2.1 使用的 `metadata_errors` 参数已在 PyAV 19 中移除。

启动脚本会检查虚拟环境中的 Python 是否可运行。若原 Python 已卸载或移动，会自动寻找可用的 Python 3.10+，将旧环境保存在 `.local/venv-backups/`，再重建环境并安装依赖。若 `py` 的默认版本失效，也会尝试其他版本；未找到可用 Python 时会保留旧环境并提示安装。

首次配置时执行：

```bash
cd local_transcriber
python -m venv .venv
.venv\\Scripts\\activate
pip install -r requirements.txt
```

以后直接双击项目根目录的 `StartAudioRecognition.bat` 即可启动服务。也可以在项目根目录执行：

```bash
local_transcriber\\.venv\\Scripts\\python.exe -m uvicorn local_transcriber.app:app --app-dir . --host 127.0.0.1 --port 8765
```

服务只监听本机 `127.0.0.1`，不会保存原始音频。默认模型为 `small`、`beam_size=1`、CUDA 设备索引为 `0`；可通过环境变量 `BILI_TRANSCRIBER_MODEL`、`BILI_TRANSCRIBER_BEAM_SIZE`、`BILI_TRANSCRIBER_DEVICE_INDEX`、`BILI_TRANSCRIBER_NUM_WORKERS` 和 `BILI_TRANSCRIBER_CPU_THREADS` 调整。若没有启动服务，扩展会在确认后显示失败原因。VAD 默认过滤超过 500 毫秒的静音，并保留 200 毫秒语音边界。

本机服务只接受 HTTPS 的 B 站 CDN 音频地址，并限制下载大小和重定向；不要把服务绑定到 `0.0.0.0`。

注意：音频只在本机转写，但完整识别字幕仍会按照现有设置发送到 OpenRouter。

部分 B 站 CDN 可能要求页面请求头或短期签名。若播放器尚未加载音频资源，请刷新视频后再确认。

本机服务测试：

```bash
python -m unittest discover local_transcriber/tests
```

（当前仓库的 Node 测试仍使用 `npm test`。）

### AMD NPU（Windows / Ryzen AI 300 系列）

新增独立入口 `StartAudioRecognitionNPU.bat`，使用 AMD 官方 whisper.cpp 的 VitisAI 后端。编码器运行在 NPU，解码和 VAD 使用 CPU；原 CUDA/CPU 启动入口保留。普通 faster-whisper 或普通 whisper.cpp 构建不能替代此后端。

准备条件：Python 3.10+、Git、Visual Studio 2022 的“使用 C++ 的桌面开发”（含 CMake）、AMD NPU 驱动 `.280` 或更新版本，以及 [AMD FlexML 1.7 运行库](https://account.amd.com/en/forms/downloads/ryzenai-eula-public-xef.html?filename=flexmlrt1.7.0-win.zip)。下载页如要求登录或接受许可，请在浏览器完成。

在项目根目录运行（把运行库路径改为实际下载位置）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\SetupNPU.ps1 -RuntimeArchive "$env:USERPROFILE\Downloads\flexmlrt1.7.0-win.zip" -Proxy http://127.0.0.1:10808
```

代理参数可省略；已解压的运行库可改用 `-RuntimeDirectory 'C:\path\flexmlrt'`（该目录内应有 `setup.bat`）。只下载模型可使用 `-ModelsOnly`。脚本固定源码与模型版本，校验模型 SHA256，重复运行会复用已校验的文件；不修改系统代理或 PowerShell 的持久执行策略。运行库、源码和编译产物保存在 `.local/`，模型保存在 `local_transcriber/models/`，均不提交 Git。

准备成功后双击 **`StartAudioRecognitionNPU.bat`**。首次启动自动安装公共 Python 依赖，不要求 faster-whisper/NVIDIA 包。服务地址仍为 `http://127.0.0.1:8765`，不能与原服务同时占用同一端口。

默认中文、多语言 `small` 模型、`beam_size=1`，保留时间范围、分段继续、简体中文及 VAD（500ms 静音、200ms 边界）。以下可选环境变量用于自定义安装：

| 变量 | 用途 / 默认值 |
| --- | --- |
| `BILI_TRANSCRIBER_DEVICE` | `npu`（专用启动脚本自动设置） |
| `BILI_TRANSCRIBER_NPU_CLI` | `.local/amd-whisper/build/bin/Release/whisper-cli.exe` |
| `BILI_TRANSCRIBER_NPU_MODEL` | `local_transcriber/models/ggml-small.bin` 的绝对路径 |
| `BILI_TRANSCRIBER_NPU_VAD_MODEL` | `local_transcriber/models/ggml-silero-v6.2.0.bin` 的绝对路径 |
| `BILI_TRANSCRIBER_NPU_TIMEOUT` | 每个范围推理超时，默认 840 秒，包含必要的模型冷启动时间；FFmpeg 转码另限 600 秒 |
| `BILI_TRANSCRIBER_CPU_THREADS` | CPU 解码线程数，0 使用 whisper.cpp 默认值 |

更换模型时，需要将同名 `-encoder-vitisai.rai` 放在 `.bin` 旁边；准备脚本只下载 `small`。NPU 后端不使用 CUDA 的计算类型、设备索引及 workers 设置。首次识别时启动常驻 worker，跨范围、跨视频复用 Whisper、NPU 和 VAD 模型；连续空闲 5 分钟后释放，下次请求重新加载。等待“继续”也计入空闲时间。请求之间清除文本上下文和随机采样状态，保留单次请求内部的上下文行为。

准备脚本会应用仓库内的 AMD 编码器兼容性补丁：当前官方 `.rai` 包含隐藏状态和额外的 K/V 缓存输出，补丁按形状选择隐藏状态，并在编码器上下文中复用其他输出的缓冲区，避免每次编码重新分配和清零。编码失败会返回错误。

**旧版 NPU 用户需要重新运行 `SetupNPU.ps1`。** 脚本会安全升级上一版已知补丁，重复执行会校验并复用当前补丁；遇到未知源码改动、暂存改动或未跟踪文件会停止。现有 `BILI_TRANSCRIBER_NPU_CLI` 配置继续有效，但指定的二进制必须支持新版 `--bili-worker` 协议；普通 CLI 单次运行方式仍可用。worker 使用本机管道通信，不增加监听端口。

`GET /v1/health` 保留原字段，并增加 `backend`、`device`、`ready`、`initialized`；NPU 还返回 `missing` 文件清单。`ready` 表示平台和所需文件检查通过，**不代表已验证硬件推理**。实际运行出现“AMD NPU 编码器初始化成功”日志且转录成功，才说明 NPU 后端工作；`initialized` 表示当前存活 worker 已完成 NPU 初始化，空闲释放或进程退出后变为 `false`。初始化失败会报告错误，不悄悄回退 CPU。取消正在推理的任务、推理超时或协议异常会终止并回收 worker，清理任务音频及输出文件；当前任务不自动重试，下一次任务重新加载。关闭服务会回收 worker，Windows 进程 Job Object 同时保障父进程异常退出时终止子进程。

安装完成后应使用中文音频实测，结合任务管理器 NPU 活动核对，并记录冷启动/后续耗时。官方实现说明见 [AMD whisper.cpp](https://github.com/amd/whisper.cpp#amd-ryzen-ai-support-for-npu)。音频仍在本机处理，字幕仍按扩展配置发送到 OpenRouter。


## 隐私与调试

API Key 仅写入本机的 Chrome 扩展本地存储，不会显示在视频页面。字幕文本会发送到你配置的 OpenRouter 模型。展开面板“调试信息”可查看本次请求体与原始响应，便于排查模型格式问题；其中不包含 API Key。

## 测试

需要 Node.js 18+：

```bash
npm test
```
