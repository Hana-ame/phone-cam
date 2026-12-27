# phone-cam · 手机摄像头

把旧手机（Android Chrome / Edge）变成网络摄像头：**网页免安装（PWA）+ PeerJS/WebRTC P2P 串流 + 远程喊话 + 本机 storage 轮转录像**。

- 在线地址（GitHub Pages）：<https://hana-ame.github.io/phone-cam/>
  - 摄像头端（手机打开）：`/cam.html`
  - 观看端（手机 / 电脑打开）：`/index.html`
- **某些地区打不开 GitHub Pages**：Android APK 已把整个 `web/` 打包进 APK 本地加载（不需要访问 GitHub Pages）；网页版也可以下载 Release 里的 `phone-cam-vX.zip` 解压后本地起静态服务器打开，见「本地打开」。
- 源码：`web/`（纯静态，无构建步骤）；测试：`tests/`

## 功能

- **连接**：PeerJS 信令（默认 `0.peerjs.com` 公开 broker）。摄像头端固定 peer id = `pcam-<12位房间码>`；观看端输入房间码或打开观看链接即可。
- **串流**：观看端发起 `peer.call`，摄像头端 `call.answer(摄像头流)` 回传视频 + 手机麦克风（环境声）；同一条连接里双向语音。
- **远程喊话**：观看端「按住说话」（或空格键）才打开观看端麦克风轨，松手关闭；摄像头端显示「🔊 远程正在喊话」并外放。
- **远程指令**（DataConnection）：切换前后镜头、手电筒、画质 1080p/720p/480p/360p、查询状态；摄像头端直播页和观看端都有画质下拉框，可随时切换。
- **画质**：
  - 采集用 `exact` 强制真实请求分辨率（竖屏方向互换兜底，不支持才退回 `ideal`），默认 720p@30fps，避免手机 Chrome 用 `ideal` 时落回 640×360 / 640×480。
  - WebRTC 发送端设 `maxBitrate`（720p 4 Mbps / 1080p 6 Mbps / 480p 2 Mbps / 360p 1 Mbps）+ `maxFramerate` + `degradationPreference='maintain-resolution'` + `contentHint='detail'`，避免默认 balanced 为了保帧率砍分辨率。
  - 手机端日志每 15 秒打一行 `推流: 1280x720 @ 30fps · xxx kbps · VP8/H264 · 限速=none/bandwidth/cpu · 上行可用 ...`，用来判断受限于采集、带宽还是 CPU；观看端「状态」显示收到分辨率/帧率/码率/丢包/RTT/解码器。
- **本机滚动录像（storage 轮转）**：
  - 摄像头端 `MediaRecorder` 分段录制（默认 60 秒/段，可选 30 秒/1/3/5 分钟），每段写成 `recordings/rec-YYYYMMDD-HHMMSS-mmm.webm` 存到浏览器 OPFS。录像码率跟随画质档位（720p 3 Mbps / 1080p 4.5 Mbps / 480p 1.5 Mbps / 360p 0.8 Mbps，之前固定 1.2 Mbps 偏糊）。
  - 总大小超过容量上限（512MB / 1GB / 2GB / 4GB / 8GB，默认 2GB）时自动删除最旧的段（`rotateStorage`）。**先腾空间再写**（写之前按「已有 + 新段 ≤ 上限」删旧）；单段本身超过上限时直接丢弃该段、保留历史；写入遇 `QuotaExceededError` 会循环删最旧直到释放够本段大小再重试（最多 3 次）；启动时按浏览器实际配额的 70% 收紧上限（避免写满配额），并清理上次失败残留的 `.crswap` 等非录像文件；`createWritable` 失败会 `abort()` 释放临时文件；页面启动时如果已有录像超上限会立刻清一次。
  - **清空 / 删除 / 写入 / 轮转串行化**（`opQueue`）+ `clearEpoch`：录制中点观看端「清空」会立即作废当前段并递增 epoch，已停下正排队落盘的旧段发现 epoch 变化直接丢弃，不会在清空后“复活”；清空后自动重新开始录像。观看端录像面板有「清空」按钮可一键删除手机上的全部录像。
  - 观看端面板可列录像、下载并回放（DataConnection 分块传输，带背压；同一连接并发 `get` 会被锁拦截）、删除；指令连接中途断开时自动清掉下载中状态，重连后可继续操作。
  - 启动时申请 `navigator.storage.persist()`，尽量避免被系统回收；启动日志会打印 `站点存储: 已用 / 配额 / 录像上限`。
- **自愈**：信令断线 `reconnect()` / `unavailable-id` 退避重建；画面 9 秒不前进自动重拨；视频轨结束自动重启摄像头；切换镜头/重连期间录像自动收尾并续段。
- **PWA**：添加到主屏幕；Service Worker 联网优先、断网回退缓存（缓存键按 origin+pathname 归一化并忽略 `?v=`，避免弱网串旧版本）。
- **屏幕常亮**：Wake Lock（页面在前台时）。

## 息屏运行（Android 壳 APK）

网页 / PWA 受浏览器限制，手机锁屏后无法继续用摄像头（必须前台常亮）。要**息屏也能继续推流 + 录像**，用同仓库 `android/` 的 Android 壳：

- 壳是 **本地离线页面**：构建时 Gradle 把仓库 `web/` 全部打进 APK `assets/`，`MainActivity` 通过 `WebViewAssetLoader` 同款虚拟 https 源 `https://appassets.androidplatform.net/phone-cam/cam.html` + `shouldInterceptRequest` 从 APK 内读取页面和脚本——**不访问 GitHub Pages，所在地区打不开网页也能用**；页面/JS 更新随新 APK 一起发。内置页面具备安全上下文，WebView 里仍可申请摄像头/麦克风与使用 OPFS 录像。
  - 权限与导航收紧：只信任 `https://appassets.androidplatform.net/phone-cam/` 前缀；`onPermissionRequest` 同时校验 origin 和当前页面 URL，只放行摄像头/麦克风；不再接受外部 `url` extra；外部链接交给系统浏览器。
  - 通知栏「停止」会通知 `MainActivity.finishAndRemoveTask()`，真正结束 WebView/摄像头并重置服务运行态；API 29+ 使用 `WIFI_MODE_FULL_LOW_LATENCY`。
  - 观看链接复制仍指向公开观看端 `https://hana-ame.github.io/phone-cam/index.html?room=...`（APK 内部页面地址其他设备访问不到）。
  - 注意：v0.2.3 起 APK 页面源从 `https://hana-ame.github.io` 换成 `https://appassets.androidplatform.net`，旧版 APK 里该 WebView 源下保存的房间码/OPFS 录像不会自动迁移（重新配对即可；需要旧录像可先装回旧版导出）。
  - 壳额外起一个 `camera|microphone` 类型的前台服务（`KeepAliveService`）+ `PARTIAL_WAKE_LOCK` + `WifiLock`，并在权限回调里放行摄像头/麦克风，锁屏后服务仍持有摄像头使用权、CPU/Wi-Fi 不休眠。
- APK 由 GitHub Actions 构建并挂在 Release 上（如 `v0.2.3` 的 `phone-cam-android-v0.2.3.apk`，固定 release 签名，直接安装；允许「安装未知来源应用」）；release 版本号由 tag 注入（`ANDROID_VERSION_NAME`，versionCode 按 `major*1000000+minor*10000+patch*100` 计算，v0.2.3 → 20300）；缺签名环境变量时 release 构建直接报错，不会静默产出未签名包；`workflow_dispatch` 重跑旧 tag 时按该 tag checkout，不会用 main 覆盖旧 Release。
- 签名：GitHub Actions Secrets 里的固定 keystore（RSA 2048，有效期 100 年）做 release 签名，后续版本可覆盖升级；`v0.2.0` 是临时 debug 签名，与后续版本签名不同，若装过需卸载一次再装新包。
- 过期说明：GitHub Release 上的 APK/zip 资产不会过期（只要仓库/Release 不删）；Actions workflow artifact 默认 90 天过期且无法设成永久（公开仓库上限 90 天），所以 **APK 不通过 artifact 分发**——`Build Android APK` 只做构建/签名校验，`Release phone-cam` 直接把构建产物 `gh release upload` 到 Release，不依赖 artifact；GitHub Secrets 也不会自动过期。artifact 过期不会影响 Release 下载，也不会改变签名 key（固定 keystore 在 Secrets 里），因此不需要卸载重装。
- 使用：打开 App → 允许摄像头/麦克风/通知权限（会自动出现「手机摄像头正在运行」常驻通知）→ 点「开启摄像头」→ 按电源键熄屏即可；通知栏「停止」或划掉任务可结束。
- 手机厂商省电策略（小米/华为/OPPO 等）可能仍会杀后台：把本 App 加入电池优化白名单 / 允许后台运行 / 允许自启动；最好插电。
- 注意：如果个别机型 WebView 在锁屏时仍暂停摄像头（厂商 WebView 差异），说明需要下一步的纯原生 Camera2 服务版本（不依赖 WebView）；当前先以壳版验证。

## 已知限制（重要）

1. **网页版无法在手机熄屏 / 锁屏 / 切后台时继续使用摄像头**（移动浏览器限制）。网页版需前台常亮；要息屏运行请装上面的 Android 壳 APK（`android/`）。
2. **未配置 TURN**：`web/common.js` 里只配了 STUN（`stun.miwifi.com`、`stun.l.google.com`）。同一局域网 / 多数家用 NAT 可直连；跨运营商、对称 NAT 可能连不上，需自建 coturn 并把 TURN 加到 `ICE_SERVERS`。
3. 录像存在摄像头手机浏览器的站点 Storage（OPFS）里：清除站点数据 / 卸载浏览器会丢；`persist()` 也不保证永不被回收。
4. 录像编码一般为 webm（VP8+Opus）；部分浏览器可能落到 mp4。
5. iOS Safari 限制较多（后台、静音、MediaRecorder 行为差异），推荐 Android Chrome / Edge。

## 使用

1. 手机打开 `https://hana-ame.github.io/phone-cam/cam.html`（建议「添加到主屏幕」）。
2. 选择镜头/画质、麦克风、录像开关与容量上限，点「开启摄像头」，允许摄像头/麦克风权限。
3. 把房间码或「复制观看链接」发到观看设备，打开 `index.html?room=<房间码>`，点「连接」。
4. 观看端按住「按住说话」喊话；下方「手机录像」面板可刷新、播放/下载、删除分段。

## 本地打开（GitHub Pages 打不开时）

- **手机当摄像头（息屏）**：直接装 Release 里的 APK（`v0.2.3+`），页面和脚本都在 APK 内，不联网加载网页。
- **浏览器 / 观看端**：从 Release 下载 `phone-cam-vX.zip` 解压，在解压目录起本地静态服务器后打开 `http://localhost:8123/index.html`（观看端）或 `cam.html`（摄像头端，需要安全上下文才能拿摄像头/麦克风：`localhost` 或 HTTPS 可以；局域网 HTTP IP 不行）：
  ```bash
  node tests/static-server.mjs 8123   # 或 python3 -m http.server 8123（在 web/ 目录里）
  ```
- 注意：页面本地化只解决「加载页面」；PeerJS 信令仍默认连 `0.peerjs.com`（若信令也被阻断需要自建 PeerJS server，改 `common.js` 里的 PeerJS 配置）。

## 本地调试与测试

```bash
# 1) 本地静态服务器
node tests/static-server.mjs 8123

# 2) headless Edge（假摄像头/假麦克风），另开一个终端
#    必须加 --mute-audio：假设备的测试声音不会外放；测试脚本结束会自动关闭两端标签页
msedge --headless=new --mute-audio --remote-debugging-port=9333 \
  --user-data-dir=/tmp/pcam-edge-test \
  --use-fake-ui-for-media-stream --use-fake-device-for-media-stream \
  --autoplay-policy=no-user-gesture-required about:blank

# 3) 联调（24 项：双端连接、720p 采集+发送端码率、双向音频轨、按住说话、本地录像与轮转、观看端列表/下载/回放、切镜头续录、信令断开重连、切画质 480p、超上限单段丢弃保留历史、录制中清空不复活旧段、下载态在连接断开时重置）
node tests/e2e.mjs 9333 8123
```

- 测试用 URL 参数：`cam.html?room=<room>&autostart=1&seg=3&capmb=1`（`seg` 分段秒数，`capmb` 容量上限 MB；`rec=0` 关闭录像）。
- 调试对象：`window.__pcamCam`（摄像头端状态，含 `rec`）、`window.__pcamViewer`（观看端状态）。

## 画质排查

如果觉得画面糊：
1. 观看端点「状态」看实际收到的 `画面 W×H · fps · kbps`。分辨率低（如 640×360）说明手机采集没拿到高分辨率；码率低 / `丢包` 高说明网络带宽不够（P2P 直连带宽受限时 WebRTC 会自适应降质量；手机端日志 `限速=bandwidth` 可确认）。
2. 手机端打开「运行日志」看 `摄像头 1280x720 @ 30fps` 与每 15 秒的 `推流: ... 限速=none/bandwidth/cpu`。`限速=cpu` 说明手机同时采集+推流+录像编码扛不住，可把画质降到 480p 或关掉录像。
3. 画质下拉框在摄像头端直播页底部和观看端控制栏都能切（1080p 需要手机摄像头支持和更高上行带宽，1080p 推流上限 6 Mbps、录像 4.5 Mbps，2GB 容量约 60 分钟）。

## 部署 / 发布（全部走 GitHub Actions，本机不构建）

- push 到 `main` 且改动 `web/**` 或 `.github/workflows/pages.yml` → `pages.yml` 自动部署到 GitHub Pages（需仓库 Settings → Pages → Source = GitHub Actions）。
- push 到 `main` 且改动 `android/**` 或 `web/**` → `android.yml` 跑 release 构建 + `apksigner` 校验（不上传会过期的 workflow artifact）。
- 推送 `v*` tag（或手动 `workflow_dispatch` 填 tag）→ `release.yml` 把 `web/` 打成 `phone-cam-<tag>.zip` + `.sha256` 并创建 GitHub Release：

```bash
git tag v0.1.0
git push origin v0.1.0
```

## 目录

```
web/                       # 部署到 Pages 的静态站点
  cam.html / cam.js        # 摄像头端
  index.html / viewer.js   # 观看端
  common.js / style.css    # 公共工具 / 样式
  sw.js / manifest.webmanifest / icons/
  vendor/peerjs.min.js     # PeerJS 1.5.4
tests/                     # 本地静态服务器 + headless Edge e2e
.github/workflows/         # pages.yml（Pages）+ release.yml（Release zip）
```