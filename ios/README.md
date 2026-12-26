# Agents for iPhone

用 iPhone 连接公司的 Agents 实例，在已有项目里查找 agent、读历史、发送文字和接收实时回复。任务仍在公司服务器执行。无需增加服务端接口或开放公网端口。

## 在 Mac 上安装

1. 准备 Xcode 16 或更新版本和 iOS 17 或更新版本的 iPhone。用 Xcode 打开 `Agents.xcodeproj`，选择 **Agents** 应用目标。不要把仅用于核心测试的 `Package.swift` 当作 App 工程打开。
2. 在 Xcode 的 Settings → Accounts 添加 Apple 账号。进入目标的 Signing & Capabilities，勾选 Automatically manage signing，选择自己的 Team，把示例 Bundle Identifier 换成团队唯一的值。
3. 将 iPhone 连接到 Mac 并信任设备。如系统提示，按提示在 iPhone 上启用开发者模式。在 Xcode 选择这台 iPhone，按 ⌘R 安装运行。也可以先选 iPhone 模拟器检查界面。详见 [Apple 真机运行指南](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)。

## 首次连接

1. 连接公司 VPN。在 Safari 确认能访问平台的登录页。若要使用公司签发的 HTTPS 证书，请先按公司 IT 要求让设备信任它。
2. 打开 Agents，填写平台根地址，包括协议和非默认端口，例如 `https://agents.example.com`。不要带项目路径、`/api`、查询参数、账号或密码。
3. 点 **测试连接**。此时只请求 `GET /api/auth/status`。通过检查后输入平台账号和密码。更改地址需要重新测试。仅保存上一次通过测试的地址，登录凭证和草稿只放在内存里。进程退出后需要重新登录。
4. 左侧抽屉按项目分组。顶部搜索可匹配项目名和折叠项目中的 agent 名，列表可下拉刷新。进入对话可读最近 40 条消息，点顶部按钮加载更早记录。已有归档按所有者权限读取。点左上角菜单或从屏幕左缘右滑，切换 agent。
5. 有写权限的对话可以发送文字。若显示送达未确认，先刷新核对历史。平台回传匹配的消息时会解除锁定。手动解除后若已送达，请清空草稿。抽屉底部的账号菜单可以退出登录。

## 连接排查

- 测试失败时先检查 VPN 路由、端口、证书和 iPhone 的本地网络权限。若平台使用反向代理，需转发同源的 `/api` 请求及 WebSocket Upgrade。请直接使用最终地址。
- 建议使用 HTTPS。为兼容内网部署，客户端也允许私有 IPv4 地址和本机回环的 HTTP 连接。使用 HTTP 需显式确认，密码、会话凭证和对话内容在 HTTP 层均为明文。启用了 Secure Cookie 的服务器需要 HTTPS。参见 [Apple 本地网络传输设置](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsallowslocalnetworking)。
- 仅显示可读的项目对话。普通终端、尚未绑定的对话、子 agent、只读授权和要求网页处理的发送保护可能限制读取或写入。首版不负责启动或恢复已结束的进程。附件、交互式工具审批、后台推送和项目管理请用现有平台。
- 本版在前台订阅当前 agent 的实时消息。返回前台或连接中断后会重新读取最近历史。不会自动重发输入。网络中断期间，已在服务器运行的任务按平台规则继续执行。

## 验证

在本目录执行以下命令。第一条覆盖协议与状态处理，第二条在安装了 iOS 模拟器 SDK 的 Mac 上构建完整应用。

```sh
swift test
xcodebuild -project Agents.xcodeproj -scheme Agents -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

在 iPhone 上用测试账号核对 VPN 关闭与恢复、地址修改、密码错误、只读权限、切换两个 agent、分页、键盘遮挡、长回复、退后台重连和退出登录。断网期间结果不确定的消息应保留草稿，恢复后只显示一次。
