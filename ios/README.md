# Agents for iPhone

2.0 保留签名安装的独立 App，平台登录和整个工作区由 WKWebView 加载服务器上的手机 Web 界面。网页和 App 连接同一台服务器时使用同一版界面。旧原生版需要重新编译安装一次，服务端也需要更新到包含手机首页的版本。后续纯网页更新在下次加载时生效。没有新增公网入口或原生账号密码接口。

## 在 Mac 上安装

1. 准备 Xcode 16 或更新版本和 iOS 17 或更新版本的 iPhone。用 Xcode 打开 `Agents.xcodeproj`，选择 **Agents** 应用目标。不要把仅用于核心测试的 `Package.swift` 当作 App 工程打开。
2. 在 Xcode 的 Settings → Accounts 添加 Apple 账号。进入目标的 Signing & Capabilities，勾选 Automatically manage signing，选择自己的 Team，把示例 Bundle Identifier 换成团队唯一的值。
3. 将 iPhone 连接到 Mac 并信任设备。如系统提示，按提示在 iPhone 上启用开发者模式。在 Xcode 选择这台 iPhone，按 ⌘R 安装运行。也可以先选 iPhone 模拟器检查界面。详见 [Apple 真机运行指南](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)。

## 首次连接

1. 连接公司 VPN。在 Safari 确认能访问平台的登录页。若要使用公司签发的 HTTPS 证书，请先按公司 IT 要求让设备信任它。
2. 打开 Agents，填写平台根地址，包括协议和非默认端口，例如 `https://agents.example.com`。不要带项目路径、`/api`、查询参数、账号或密码。
3. 点 **测试连接并进入**。首次检测通过无登录凭证的 `GET /api/auth/status` 确认平台已初始化，不接受跳转。成功后在网页上输入平台账号和密码。正常重新打开会使用已验证的地址，是否需要再次登录由该服务器的会话决定。
4. 在「Agent」展开自己的项目，点 agent 进入全屏对话。点顶栏项目名或 agent 名向下展开列表，消息正文左滑引用，右滑或空白处左滑返回。渠道会话在「Super Agent」，账号和平台设置在「我的」。详见[手机工作区](../docs/ui-density-audit.md#手机工作区)。

在「我的」顶部切换浅色、深色和跟随系统。应用与 Safari 分别保存选择。聊天输入框下方的麦克风调用浏览器语音识别，结果先写入草稿。部分 WebKit 环境、网络或权限设置下不可用，可以使用 iPhone 键盘上的听写按钮。

## 切换和排查

- 登录页、「我的」分类页和连接失败页可更改服务器。切换会关闭当前工作区，请先保存草稿。App 按服务器地址使用独立的 [WebKit 网站数据存储](https://developer.apple.com/documentation/webkit/wkwebsitedatastore/init(foridentifier:))，与 Safari 分开。更改服务器会保留原登录状态，如需退出请先在「我的账户」退出登录。
- 检查 VPN 路由、端口、证书和 iPhone 本地网络权限。若使用反向代理，请使用最终根地址，转发同源的 `/api` 请求及 WebSocket Upgrade。不要填写会跳往另一个站点的入口。App 不会跳过证书校验。
- 优先使用 HTTPS。私有 IPv4 和本机回环地址也可在明确确认后使用 HTTP。HTTP 层的密码、会话凭证和对话均为明文。启用了 Secure Cookie 的服务器需要 HTTPS。参见 [Apple 本地网络传输设置](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsallowslocalnetworking)。
- App 退到后台时系统可能挂起网页。回前台沿用当前页面和平台实时连接恢复机制。若系统回收网页进程，可重新连接首页，先核对历史再决定是否补发。App 不自动重交消息，不包含离线聊天或原生推送。

## 验证

在本目录执行以下命令。Swift 包只覆盖服务器地址、连通响应、导航范围和下载文件名。完整 App 需要 Mac 和 iOS SDK 构建。

```sh
swift test
xcodebuild -project Agents.xcodeproj -scheme Agents -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

用隔离测试账号在 Safari 和已签名的 App 对照检查项目分组、未读消息、搜索、切换项目和 agent、历史分页、双向滑动返回、顶栏账号与余额、中文键盘、图片预览和下载、权限和退出。验证断开 VPN 再恢复、退到后台再回来、修改地址和过期登录。核对网络中断时不会重复提交。App 独有的服务器切换需在登录页和「我的」各检查一次。
