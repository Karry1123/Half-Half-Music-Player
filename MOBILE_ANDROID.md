# Android 专项优化与部署清理

当前 Android 入口是 `public/dashboard.html`，`src/App.jsx` 是另一套 React/WebRTC 页面。Android 构建会把前者作为启动页面；不能只修改后者。本次修改全部在本地，没有推送、发布或创建 Release。

## 已落地

- viewport 使用 `width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content`，保留缩放能力。
- Tailwind 保持手机单列、桌面多列；触屏按钮至少 44px 高，表单字体至少 16px。
- `public/mobile.css` 同时支持 Capacitor 8 注入的 `--safe-area-inset-*` 和浏览器 `env(safe-area-inset-*)`。顶部、横屏两侧和底部均留出安全区。
- `ResizeObserver` 测量播放器实际高度，为内容预留滚动空间。键盘检测兼容窗口和 visualViewport 一起缩小的情况，输入时隐藏底栏；Android Activity 使用 `adjustResize`。
- `public/mobileRuntime.js` 是唯一 Android 返回事件入口。弹层按打开顺序后进先出；随后关闭试听、搜索结果，播放台回大厅，房间等待/连接状态退出房间（对方已连上后返回手势不再离开房间，只有带确认框的离开按钮可以）；根视图两秒内再按一次才离开：正在播放、等待恢复或在房间里时是退到后台（`minimizeApp`，等同 Home 键，音乐和连接保持，提示“再按一次返回桌面…”），空闲时才真正结束 Activity（`exitApp`）。播放器和 P2P 连接都在 WebView 里，结束 Activity 会让音乐停止。退出某一层会清除上次退出计时。返回搜索时使未完成请求失效，防止结果重新弹回。
- 更新提示也可返回关闭；已开始的 APK 下载不会因关闭提示而中止。
- Android 音频直接使用 HTMLAudioElement，避免分析器所在 AudioContext 挂起造成静音。浏览器仍保留频谱分析。Android 因此不显示真实音频频谱。
- 自研 `PlaybackService`（`android/app/src/main/java/com/halfhalf/musicplayer/`）同时持有 MediaSession、MediaStyle 通知和 PARTIAL_WAKE_LOCK：通知显示封面大图、歌手、同步状态、可拖动进度条和上一首 / 播放暂停 / 下一首；锁屏和耳机媒体键走同一个会话。JS 侧只有 `public/nativePlayback.js` 一条通道：订阅 store 推送状态，切歌时抓封面缩到 512px 推给原生缓存。暂停 2 秒后退出前台并释放锁但保留通知可继续；清掉曲目或从最近任务划掉才撤通知。第三方前台服务插件已移除。Android 上不再使用 WebView 自己的 `navigator.mediaSession`，避免两套会话互相覆盖。
- 桌面小组件 `PlayerWidgetProvider`（4×2）与 `PlayerWidgetSmallProvider`（2×2）读取 `PlaybackStateStore` 快照，采用「双色流光」：封面主色生成深浅双色渐变，保留奶油白文字、琥珀色播放键与完整三键控制，4×2 显示清晰封面和播放进度，2×2 使用左上角小封面，Android 12+ 保留系统圆角。服务在状态变化和播放中每 30 秒刷新；服务活着时按钮直达服务，进程被杀后带动作拉起 App，由 JS 在曲库恢复后执行。
- 状态栏图标颜色随主题切换（`public/systemUi.js` 调 Capacitor 核心 `SystemBars.setStyle`），`theme-color` 同步；未固定主题时跟随系统深浅色变化。横屏允许绘制到刘海 / 打孔下方（`layoutInDisplayCutoutMode=shortEdges`），固定定位的底栏和迷你播放条在两侧留出安全区；软键盘弹出时底栏下滑让位。
- `scripts/bundle-dashboard.mjs` 在构建时打包 React、htm、PeerJS 等依赖并编译 Tailwind；APK 不再依赖 CDN 才能显示页面。音乐搜索、房间连接仍需要网络。

## 后台播放的边界

Manifest 原先已包含 `WAKE_LOCK`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MEDIA_PLAYBACK`、`POST_NOTIFICATIONS` 和 `foregroundServiceType="mediaPlayback"`，所以“再加一遍权限”不是修复。

MediaSession 用于系统媒体交互，前台服务用于提高运行优先级；二者都不是 JavaScript 或 AudioContext 永不挂起的保证。没有添加静音循环或无意义心跳。别的应用真正抢占音频焦点时，暂停可能是正确行为。强行停止应用、厂商省电限制、WebView 渲染进程被终止，仍能中断播放。

如果产品要求脱离 Activity/WebView 生命周期持续播放，应继续迁移到 **Media3 ExoPlayer + MediaSessionService**：服务持有播放器、原生队列和音频焦点，JS 仅发送命令和订阅状态。本次仍保留现有 HTMLAudio/P2P 同步架构，不声称已经完成这项原生播放器迁移。后台 WebRTC 心跳/精确同步也不能仅靠 FGS 保证。

参考：[Android 后台播放](https://developer.android.com/media/platform/mediaplayer/background)、[Capacitor App 返回键](https://capacitorjs.com/docs/apis/app)、[System Bars 安全区域](https://capacitorjs.com/docs/apis/system-bars)。

## 本地曲库到底存在哪里

| 环境 | 音频、封面与元数据 | 特点 |
|---|---|---|
| 网页 | IndexedDB：Blob 与元数据分表 | 不要求任意文件系统访问；按网站 origin 隔离；可能受到浏览器配额/清理策略影响 |
| Android | Capacitor Filesystem `Directory.Data/library-v1/` | App 私有目录；无需公共存储权限；重启/覆盖安装保留，清除应用数据或卸载删除 |

Android WebView 能使用 IndexedDB，但无需把它作为新曲库的主存储。本次原生适配器将音频、封面和每首曲目的 JSON 全部放入私有目录，不进行双份新缓存。写入时分块传输 base64，音频写完再提交元数据；读取音频使用 `convertFileSrc()`，避免一次性通过桥返回巨大 base64 字符串。当前播放器/P2P API 最终仍需要 Blob；超大文件完全流式播放需要下一阶段更改播放器和传输协议。

统一入口：`public/libraryStorage.js`。调用方继续使用：

```js
import * as Library from './libraryStorage.js';
await Library.saveTrack(file, { title: file.name, fileName: file.name });
const tracks = await Library.listTracks({ sort: 'addedAt', order: 'desc' });
const audioBlob = await Library.getBlob(tracks[0].id);
await Library.deleteTrack(tracks[0].id);
```

完整接口还有 `getTrack/findByHash/findBySource/updateTrack/markPlayed/coverUrl/usage/requestPersist/subscribe/exportTrack/exportAll/clearAll`。

首次新版 Android 启动会把旧 IndexedDB 曲库迁移到私有目录，按指纹去重，可在失败后重试。迁移标记仅在全部成功后写入；旧 IndexedDB 保留作为备份，不自动删除，因此迁移期间需要额外空间。迁移后的新保存/删除仅影响原生曲库。旧数据备份不代表两个库持续同步。当前采样指纹是去重标识，不是安全校验哈希。

“导出”与“离线保存”是两件事：Android 离线保存不等于系统 Downloads 文件夹。当前单曲导出复制到缓存后交给系统应用打开/分享，不宣称已经永久保存到 Downloads；批量浏览器下载在 Android 禁用。需要批量保存到用户指定公共目录时应单独实现 SAF 文件夹授权。

## 清理清单

| 文件/目录 | 处理 | 原因 |
|---|---|---|
| `vercel.json`、`vite.config.js`、`index.html`、`package*.json` | 保留 | 前端构建与 Vercel 路由/缓存 |
| `render.yaml`、`Dockerfile`、`.dockerignore`、`deploy/docker-entrypoint.sh` | **必须保留** | Render 配置为 Docker runtime，Docker 是当前后端部署依赖 |
| `server/`、`music-service/` 及其锁文件 | 保留 | 信令、ICE、搜索/解析/下载后端 |
| `capacitor.config.json`、`android/` 原生源码、Gradle wrapper | 保留 | Android 可复现构建；不要删除 wrapper JAR |
| `scripts/write-app-config.mjs`、`bundle-dashboard.mjs`、`prepare-android-web.mjs`、`gradle.mjs` | 保留 | 三种目标的实际构建链路 |
| `.github/workflows/build-apk.yml` | 保留 | 可选 APK CI/版本更新来源，本次没有触发发布 |
| `.github/workflows/deploy-pages.yml` | 保留 | GitHub Pages（karry1123.github.io/Half-Half-Music-Player/dashboard.html）作为国内访问的主入口；Vercel 继续保留 |
| `dist/`、`android/**/build/`、`node_modules/`、Gradle 缓存 | 可重新生成，忽略 | 不属于源码；本次保留构建结果便于验收 |
| `.env*`、签名密钥、本机 SDK 路径、IDE 文件 | 忽略 | 环境与凭据不得进入版本库；保留 `.env.example` |
| `src/` | 暂不删除 | Vercel 根入口仍依赖这一套页面；合并两套 UI 后才能退役 |

`.dockerignore` 已排除 Android 工程、APK、签名文件、构建缓存，减少 Render 上传的构建上下文。`.gitignore` 已补充构建缓存、IDE、APK/AAB 和本地环境文件。旧 DEPLOY/README 中的 Pages 指南仅供历史参考，以本清单为准。

建议结构（无需为了整洁而立即搬动所有路径）：

```text
android/             原生工程
src/                 React 原入口
public/              Dashboard 与共享存储/移动端模块
server/              信令与 ICE
music-service/       音乐后端
scripts/             构建与开发脚本
deploy/              Render 容器入口
tests/               回归测试
.github/workflows/   APK 构建
docs/                后续可集中 README 之外的专题文档
package.json / package-lock.json
vite.config.js / vercel.json / render.yaml
capacitor.config.json / Dockerfile / .dockerignore / .gitignore
```

## 验收

运行 `npm test`、`npm run cap:sync`、`npm run android:debug`。构建时设置公开的 `MUSIC_API_URL` / `SIGNAL_URL` 等配置；未设置音乐服务地址的 APK 会使用演示搜索，不会自动连接你的 Render 实例。不要把 API_TOKEN 写进前端构建产物。

真机清单：320/360/390px 竖屏、横屏、手势/三键导航；设置/本机曲库/二维码/试听/搜索/房间等待逐层返回；根视图双击退出（空闲）或退到后台（播放中 / 房间内，音乐不停）；搜索键盘开关；导入大文件、重启后离线播放、旧库迁移后检查数量；播放时锁屏 10 分钟、微信切换、耳机媒体键、通知权限拒绝、来电音频焦点、暂停后检查前台服务停止。

以下附录直接摘录本次实现，完整集成见 `public/dashboard.html`。

## 统一 Android 返回键实现

```js
import { nativePlugin } from './nativeBridge.js';
// One owner for Android back events. Layers are ordered by opening time.
const layers = [];
export function pushBackLayer(close) {
  const layer = { close };
  layers.push(layer);
  return () => { const i = layers.indexOf(layer); if (i >= 0) layers.splice(i, 1); };
}

// At the root, two presses within two seconds leave the app. The player and the room connection live
// in the WebView, so finishing the Activity would stop the music: while `background()` returns a hint
// (something is playing, or a room is open) the second press only moves the task to the back, like the
// Home button; otherwise it really exits.
export function createBackHandler({ keyboard, navigate, notify, exit, minimize = exit, background = () => '', now = Date.now }) {
  let lastPress = null;
  return () => {
    if (layers.length) { lastPress = null; layers.at(-1).close(); return; }
    if (keyboard() || navigate()) { lastPress = null; return; }
    const time = now(), stay = background();
    if (lastPress !== null && time - lastPress < 2000) { lastPress = null; if (stay) minimize(); else exit(); }
    else { lastPress = time; notify(stay || '再按一次退出应用'); }
  };
}

export async function installAndroidBack(options) {
  const cap = window.Capacitor;
  if (cap?.getPlatform?.() !== 'android') return () => {};
  const app = nativePlugin('App');
  const handle = await app.addListener('backButton', createBackHandler({
    ...options, exit: () => app.exitApp(), minimize: () => app.minimizeApp(),
    keyboard: () => {
      const el = document.activeElement;
      if (el?.matches('input, textarea, [contenteditable="true"]')) { el.blur(); return true; }
      return false;
    },
  }));
  return () => handle.remove();
}

```

## 安全区域与触屏 CSS

```css
:root {
  --safe-top: var(--safe-area-inset-top, env(safe-area-inset-top, 0px));
  --safe-bottom: var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px));
  --safe-left: var(--safe-area-inset-left, env(safe-area-inset-left, 0px));
  --safe-right: var(--safe-area-inset-right, env(safe-area-inset-right, 0px));
  --player-height: 0px;
}
* { box-sizing: border-box; }
html, body { margin: 0; width: 100%; min-width: 0; overflow-x: clip; }
body { padding: var(--safe-top) var(--safe-right) 0 var(--safe-left); }
#root { min-width: 0; padding-bottom: calc(var(--player-height) + var(--safe-bottom) + 16px); }
.sticky.top-0 { top: var(--safe-top); }
.player-bar { padding: 0 var(--safe-right) var(--safe-bottom) var(--safe-left); }
[role="dialog"], [role="alertdialog"] {
  padding-top: max(16px, var(--safe-top));
  padding-bottom: max(16px, var(--safe-bottom));
  overflow-y: auto;
  overscroll-behavior: contain;
}
@media (max-width: 767px) {
  input, select, textarea { font-size: 16px !important; }
  button { min-height: 44px; }
  button[aria-label] { min-width: 44px; }
  input[type="range"].hh { height: 32px; }
  input[type="range"].hh::-webkit-slider-thumb { opacity: 1; width: 18px; height: 18px; margin-top: -7px; }
  .player-bar > div { padding: 8px 12px; gap: 4px; }
  .player-bar .gap-5 { gap: 12px; }
  main, section, header, .grid > *, .flex > * { min-width: 0; }
}

```

## AndroidManifest（实际完整配置）

```xml
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <application
        android:allowBackup="false"
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name"
        android:roundIcon="@mipmap/ic_launcher_round"
        android:supportsRtl="true"
        android:theme="@style/AppTheme"
        android:usesCleartextTraffic="false"
        android:networkSecurityConfig="@xml/network_security_config">

        <activity
            android:configChanges="orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode|navigation|density"
            android:name=".MainActivity"
            android:label="@string/title_activity_main"
            android:theme="@style/AppTheme.NoActionBarLaunch"
            android:launchMode="singleTask"
            android:windowSoftInputMode="adjustResize"
            android:exported="true">

            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>

        </activity>

        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="${applicationId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths"></meta-data>
        </provider>

        <service
            android:name=".PlaybackService"
            android:exported="false"
            android:foregroundServiceType="mediaPlayback" />
        <receiver android:name=".PlayerWidgetProvider" android:exported="true">
            <intent-filter><action android:name="android.appwidget.action.APPWIDGET_UPDATE" /></intent-filter>
            <meta-data android:name="android.appwidget.provider" android:resource="@xml/widget_player_info" />
        </receiver>
        <receiver android:name=".PlayerWidgetSmallProvider" android:exported="true">
            <intent-filter><action android:name="android.appwidget.action.APPWIDGET_UPDATE" /></intent-filter>
            <meta-data android:name="android.appwidget.provider" android:resource="@xml/widget_player_small_info" />
        </receiver>
    </application>

    <!-- Network -->
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />

    <!-- Background audio playback -->
    <uses-permission android:name="android.permission.WAKE_LOCK" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />

    <!-- Install the downloaded update APK through the system package installer (the user still has to confirm). -->
    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />

    <!-- Notifications (playback notification, Android 13+ asks at runtime) -->
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />

    <!-- Legacy storage access for saving / exporting songs on old Android versions.
         Android 10+ uses scoped storage and the system file picker, which need no permission. -->
    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />
    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />
</manifest>

```

## 系统播放 UI 的数据流

```text
store ──installNativePlayback──▶ PlaybackSession.update(state) / setArtwork(id, base64)
                                      │  PlaybackStateStore（SharedPreferences）+ cacheDir/artwork/<sha1>.jpg
                                      ▼
                               PlaybackService.apply()
                                 ├─ MediaSession 元数据 / 播放状态（含封面、时长、进度）
                                 ├─ MediaStyle 通知（hold=true 时 startForeground，否则 2 秒后 detach）
                                 ├─ 唤醒锁（hold 时持有）
                                 └─ PlayerWidgetProvider.refreshAll()
通知 / 锁屏 / 媒体键 / 小组件 ──PendingIntent──▶ PlaybackService ──▶ PlaybackSessionPlugin.dispatch()
                                                     │ 插件实例在：notifyListeners("action") → session.act()
                                                     └ 不在：拉起 MainActivity 并带 hh.action，JS 恢复曲库后执行
```

### 其他应用出声时怎么处理（音频焦点）

Android 上所有音乐 App 收到的都是同一套音频焦点信号，差别只在每种信号下的选择。本项目的选择与网易云等原生播放器一致：

| 场景 | 系统行为 | 本项目 |
|---|---|---|
| 微信文字消息提示音、普通通知 | 不抢焦点，直接混音 | 不处理，音乐照常播放 |
| 导航播报、语音助手（`MAY_DUCK`） | Android 8+ 自动把本应用音量压低，播报完恢复，不回调 | 音乐不暂停；原生上报“语音类播放器出现”，页面只记录 `audioDucked` 状态，不再二次降音量 |
| 微信语音消息、导航播报（不允许压音量） | `LOSS_TRANSIENT`，WebView 暂停元素，对方结束后 WebView 自行恢复 | 页面判定为瞬时中断进入等待；WebView 重新拿到焦点自行恢复时（`play` 事件）把状态对齐为“继续播放”。只有以语音播报开始的等待，才额外在所有外部播放器消失 1.5 秒后兜底恢复 |
| 来电、微信电话 | `LOSS_TRANSIENT` + 通话模式 | 通话监听模式（见下文），挂断后继续 |
| 另一个音乐 / 视频 App 开始播放 | `LOSS`，WebView 暂停并放弃焦点 | 先按瞬时中断等待；对方媒体播放持续超过 60 秒（`mediaTimeout`）即判定为永久丢失，不再恢复并停止监听。对方播放中的空档（切视频、缓冲、暂停）不会被当成结束：永久丢失后 WebView 不会自行恢复，页面也不会抢回播放 |
| 拔耳机、蓝牙断开 | `ACTION_AUDIO_BECOMING_NOISY` | 立即暂停，不自动恢复 |

实现上 **WebView 是唯一的焦点持有者**。原生层曾经自己申请过 `AudioFocusRequest`（见提交 38d426b 之前），但 Chromium 为每个播放中的媒体元素也会申请焦点，同一进程里两个申请互相打断，导致音乐自己把自己暂停，因此改回 WebView 独占。现在 `AudioGuardPlugin` 只做传感器：监听期间注册 `AudioManager.AudioPlaybackCallback`（API 26+），把当前活动播放器按 usage 分成媒体类（`USAGE_MEDIA` / `GAME` / `UNKNOWN`）和语音类（导航、助手、无障碍、语音通话）两个计数，通过 `players` 事件推给页面；`getInterruption()` 在本应用元素被外部暂停后也返回同样的计数（此时所有媒体类播放器都属于别的 App）。分类逻辑全部在 `public/audioGuard.js` 里，可以用 Node 测试覆盖：元素出声时有语音类播放器 → 压音量状态；元素被外部暂停且存在任何外部播放器 → `lossTransient`；WebView 自行恢复或语音播报结束 → `gain` 继续；仅媒体类且持续超过 `mediaTimeout` → `loss`。

来电走独立的“通话监听模式”（`AudioGuardPlugin` + `public/audioGuard.js` 的 `callStart` / `callEnded`）：音乐正常播放时不再轮询。Android 12+ 用 `AudioManager.OnModeChangedListener` 事件发现来电（响铃或接通），更早的版本在 WebView 因焦点丢失暂停后由 `getInterruption()` 查到通话模式；进入通话后只监听通话结束（12+ 靠事件，旧版本每 500 毫秒查一次），一结束就发 `callEnded`，页面立即恢复播放并退出监听。通话时长不受 5 分钟瞬时焦点窗口限制（安全上限 2 小时）；用户在通话中手动操作或关闭“自动继续”设置即取消恢复。通话期间 `audioFocusTransient` 保持为真，前台服务和通知不会被撤，但 CPU 唤醒锁只在真正出声（`playing`）时持有，通话和等待恢复期间释放。

`hold` 的含义与旧前台服务一致：`playing || playbackPending || session.out.intent || audioFocusTransient`，切歌间隙和短暂失去焦点不会丢前台。Android 12+ 后台禁止启动前台服务时，服务退回普通通知并记录日志，页面回到前台（visibilitychange）后重推一次。

## 本次验证记录

- 音频焦点（2026-11-27，API 36 模拟器 + 一个独立包名的测试 App 用指定 usage / 焦点类型发声）：导航播报 `MAY_DUCK` 音乐不停、`audioDucked` 置位后复原；导航播报 `GAIN_TRANSIENT` 暂停 → 等待 → 播报结束自动继续；`USAGE_MEDIA` + `GAIN_TRANSIENT`（语音消息）同上；来电 `callStart` 暂停、挂断 `callEnded` 继续；`USAGE_MEDIA` + `GAIN` 持续 75 秒（另一个音乐 App）暂停等待，60 秒后转为永久丢失，对方停止后不恢复。`dumpsys audio` 确认焦点持有者是 Chromium 的 `AudioFocusDelegate`。
- 44 项 Node 测试通过，包括返回栈和原生存储模拟桥测试。
- Edge 无头浏览器：320/360/390/768/1280px 无横向溢出；屏蔽外部网络仍可加载。
- Android 桥模拟：设置 → 播放台 → 大厅 → 退出提示 → 第二次退出通过。
- 360px 播放器高 160px，内容底部预留 176px。
- Capacitor sync 与 Android assembleDebug 成功。
- 后续已在 Samsung SM-S931U / Android 17 上完成部分真机验收，并发现修复插件桥、键盘遮挡和原生媒体会话问题；以 [ANDROID_DEVICE_QA.md](./ANDROID_DEVICE_QA.md) 的实测结果与待测范围为准。
