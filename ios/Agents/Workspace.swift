import SwiftUI
import WebKit

struct Workspace: UIViewControllerRepresentable {
  let endpoint: Endpoint
  let changeServer: () -> Void

  func makeUIViewController(context: Context) -> WorkspaceController {
    WorkspaceController(endpoint: endpoint, changeServer: changeServer)
  }

  // Keep the page, draft and socket alive through rotation and foreground changes.
  func updateUIViewController(_ controller: WorkspaceController, context: Context) {}

  static func dismantleUIViewController(_ controller: WorkspaceController, coordinator: ()) {
    controller.stop()
  }
}

final class WorkspaceController: UIViewController, WKNavigationDelegate, WKUIDelegate,
  WKDownloadDelegate
{
  private let endpoint: Endpoint
  private let changeServer: () -> Void
  private let page: WKWebView
  private let spinner = UIActivityIndicatorView(style: .large)
  private let failure = UILabel()
  private let recovery = UIStackView()
  private var transfer: WKDownload?
  private var destination: URL?
  private weak var preview: WKWebView?

  init(endpoint: Endpoint, changeServer: @escaping () -> Void) {
    self.endpoint = endpoint
    self.changeServer = changeServer
    let configuration = WKWebViewConfiguration()
    configuration.applicationNameForUserAgent = "AgentsMobile/2"
    configuration.defaultWebpagePreferences.preferredContentMode = .mobile
    // Separate ports on the same company host must not share a login cookie.
    let key = "profile:" + endpoint.url.absoluteString
    let id = UserDefaults.standard.string(forKey: key).flatMap(UUID.init(uuidString:)) ?? UUID()
    UserDefaults.standard.set(id.uuidString, forKey: key)
    configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: id)
    page = WKWebView(frame: .zero, configuration: configuration)
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError() }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    page.navigationDelegate = self
    page.uiDelegate = self
    page.allowsBackForwardNavigationGestures = false
    page.scrollView.bounces = false
    page.scrollView.contentInsetAdjustmentBehavior = .never
    page.frame = view.bounds
    page.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(page)
    failure.numberOfLines = 0
    failure.textAlignment = .center
    failure.font = .preferredFont(forTextStyle: .body)
    recovery.axis = .vertical
    recovery.spacing = 16
    recovery.addArrangedSubview(failure)
    recovery.addArrangedSubview(
      UIButton(
        configuration: .filled(),
        primaryAction: UIAction(title: "重新连接") { [weak self] _ in
          self?.connect()
        }))
    recovery.addArrangedSubview(
      UIButton(
        configuration: .plain(),
        primaryAction: UIAction(title: "更改服务器") { [weak self] _ in
          self?.changeServer()
        }))
    for item in [spinner, recovery] as [UIView] {
      view.addSubview(item)
      item.translatesAutoresizingMaskIntoConstraints = false
      NSLayoutConstraint.activate([
        item.centerXAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerXAnchor),
        item.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
      ])
    }
    recovery.widthAnchor.constraint(equalTo: view.safeAreaLayoutGuide.widthAnchor, multiplier: 0.8)
      .isActive = true
    connect()
  }

  private func connect() {
    page.isHidden = false
    recovery.isHidden = true
    spinner.startAnimating()
    page.load(
      URLRequest(url: endpoint.url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
    )
  }

  func stop() {
    page.stopLoading()
    preview?.stopLoading()
    transfer?.cancel { _ in }
    clearTransfer()
  }

  private func failed(_ webView: WKWebView, _ message: String) {
    guard webView === page else {
      closePreview()
      return
    }
    spinner.stopAnimating()
    page.isHidden = true
    failure.text = message
    recovery.isHidden = false
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    if webView === page { spinner.stopAnimating() }
  }

  func webView(
    _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
    withError error: Error
  ) {
    if (error as NSError).code != NSURLErrorCancelled {
      failed(webView, "无法打开平台，请检查 VPN 和服务器地址。\n" + error.localizedDescription)
    }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    self.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    failed(webView, "页面已停止运行。重新连接后，请先核对消息是否已发送。")
  }

  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
  ) {
    guard let target = action.request.url else { return decisionHandler(.cancel) }
    let userLink =
      action.navigationType == .linkActivated && action.sourceFrame.isMainFrame
      && webView === page && page.url.map(endpoint.contains) == true
    if target.absoluteString == "agents-app://server" {
      decisionHandler(.cancel)
      if userLink, action.targetFrame?.isMainFrame == true {
        confirm("更改服务器？当前页面将关闭，未发送的内容可能丢失。原服务器的登录状态将保留。") {
          [weak self] accepted in if accepted { self?.changeServer() }
        }
      }
      return
    }
    if action.targetFrame?.isMainFrame == false {
      return decisionHandler(.allow)
    }
    guard endpoint.contains(target) else {
      decisionHandler(.cancel)
      if userLink, ["https", "http"].contains(target.scheme?.lowercased() ?? "") {
        UIApplication.shared.open(target)
      } else if webView === page && page.url == nil {
        failed(page, "平台跳转到了其他地址，请核对服务器地址。")
      }
      return
    }
    decisionHandler(action.shouldPerformDownload ? .download : .allow)
  }

  func webView(
    _ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
    decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
  ) {
    guard response.isForMainFrame else { return decisionHandler(.allow) }
    guard let target = response.response.url, endpoint.contains(target) else {
      decisionHandler(.cancel)
      return failed(webView, "无法打开其他服务器的页面。")
    }
    let http = response.response as? HTTPURLResponse
    if let status = http?.statusCode, status >= 400 {
      decisionHandler(.cancel)
      return failed(webView, "平台暂时不可用（HTTP \(status)）。")
    }
    let disposition = http?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
    decisionHandler(
      !response.canShowMIMEType || disposition.lowercased().hasPrefix("attachment")
        ? .download : .allow)
  }

  // Keep the chat mounted when the web app opens a preview in a new window.
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    guard webView === page, presentedViewController == nil,
      navigationAction.request.url.map(endpoint.contains) == true
    else { return nil }
    let child = WKWebView(frame: .zero, configuration: configuration)
    child.navigationDelegate = self
    child.uiDelegate = self
    let controller = UIViewController()
    controller.view = child
    controller.navigationItem.rightBarButtonItem = UIBarButtonItem(
      systemItem: .done, primaryAction: UIAction { [weak self] _ in self?.closePreview() })
    preview = child
    present(UINavigationController(rootViewController: controller), animated: true)
    return child
  }

  private func closePreview() {
    if preview != nil {
      dismiss(animated: true)
      preview = nil
    }
  }

  func webViewDidClose(_ webView: WKWebView) {
    if webView === preview { closePreview() }
  }

  private func alert(_ message: String, done: @escaping () -> Void) {
    guard presentedViewController == nil else { return done() }
    let dialog = UIAlertController(title: "Agents", message: message, preferredStyle: .alert)
    dialog.addAction(UIAlertAction(title: "好", style: .default) { _ in done() })
    present(dialog, animated: true)
  }

  private func confirm(_ message: String, done: @escaping (Bool) -> Void) {
    guard presentedViewController == nil else { return done(false) }
    let dialog = UIAlertController(title: "Agents", message: message, preferredStyle: .alert)
    dialog.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in done(false) })
    dialog.addAction(UIAlertAction(title: "确定", style: .default) { _ in done(true) })
    present(dialog, animated: true)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void
  ) {
    guard frame.isMainFrame else { return completionHandler() }
    alert(message, done: completionHandler)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void
  ) {
    guard frame.isMainFrame else { return completionHandler(false) }
    confirm(message, done: completionHandler)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
    defaultText: String?, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor (String?) -> Void
  ) {
    guard frame.isMainFrame, presentedViewController == nil else { return completionHandler(nil) }
    let dialog = UIAlertController(title: "Agents", message: prompt, preferredStyle: .alert)
    dialog.addTextField { $0.text = defaultText }
    dialog.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(nil) })
    dialog.addAction(
      UIAlertAction(title: "确定", style: .default) { [weak dialog] _ in
        completionHandler(dialog?.textFields?.first?.text)
      })
    present(dialog, animated: true)
  }

  func webView(
    _ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload
  ) {
    start(download, from: webView)
  }

  func webView(
    _ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload
  ) {
    start(download, from: webView)
  }

  private func start(_ download: WKDownload, from webView: WKWebView) {
    if webView === preview { closePreview() }
    guard transfer == nil else {
      download.cancel { _ in }
      return alert("请等待当前文件下载完成。") {}
    }
    transfer = download
    download.delegate = self
  }

  func download(
    _ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    decisionHandler: @escaping @MainActor (WKDownload.RedirectPolicy) -> Void
  ) {
    decisionHandler(request.url.map(endpoint.contains) == true ? .allow : .cancel)
  }

  func download(
    _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
    completionHandler: @escaping @MainActor (URL?) -> Void
  ) {
    guard download === transfer, response.url.map(endpoint.contains) == true else {
      if download === transfer { clearTransfer() }
      return completionHandler(nil)
    }
    do {
      let folder = FileManager.default.temporaryDirectory.appendingPathComponent(
        UUID().uuidString, isDirectory: true)
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
      destination = folder.appendingPathComponent(Endpoint.downloadName(suggestedFilename))
      completionHandler(destination)
    } catch {
      clearTransfer()
      completionHandler(nil)
      alert("无法保存文件，请检查可用空间。") {}
    }
  }

  func downloadDidFinish(_ download: WKDownload) {
    guard download === transfer, let file = destination else { return }
    transfer = nil
    destination = nil
    let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
    share.completionWithItemsHandler = { _, _, _, _ in
      try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }
    share.popoverPresentationController?.sourceView = view
    share.popoverPresentationController?.sourceRect = CGRect(
      x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
    (presentedViewController ?? self).present(share, animated: true)
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    guard transfer === download else { return }
    clearTransfer()
    alert("下载失败，请检查网络后重试。") {}
  }

  private func clearTransfer() {
    if let file = destination {
      try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }
    transfer = nil
    destination = nil
  }
}
