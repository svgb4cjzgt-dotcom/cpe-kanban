import SwiftUI
import WebKit

// MARK: - 入口

@main
struct CPEKanbanApp: App {
    var body: some Scene {
        WindowGroup {
            RootView()
        }
    }
}

// MARK: - 根视图

struct RootView: View {
    @State private var phase: Phase = .loading
    @State private var reloadToken = 0

    enum Phase { case loading, ready, failed(String) }

    var body: some View {
        ZStack {
            Palette.bg.ignoresSafeArea()

            WebContainer(phase: $phase, reloadToken: reloadToken)
                .ignoresSafeArea()

            switch phase {
            case .loading:
                LoadingView()
            case .failed(let msg):
                FailureView(message: msg) {
                    phase = .loading
                    reloadToken += 1
                }
            case .ready:
                EmptyView()
            }
        }
        .preferredColorScheme(.dark)
    }
}

// MARK: - 原生请求桥

/// 把 Web 层的接口请求转成原生 URLSession 请求，
/// 这样 App 内页面（file://）也能访问 http://192.168.17.1，不受跨域限制。
final class ApiBridge: NSObject, WKScriptMessageHandler {
    weak var webView: WKWebView?
    private let session: URLSession

    override init() {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 12
        cfg.timeoutIntervalForResource = 20
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: cfg)
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? NSNumber,
              let path = body["path"] as? String else { return }

        var host = (body["host"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "192.168.17.1"
        host = host
            .replacingOccurrences(of: "【", with: "[")
            .replacingOccurrences(of: "】", with: "]")
            .replacingOccurrences(of: "「", with: "[")
            .replacingOccurrences(of: "」", with: "]")
            .replacingOccurrences(of: "（", with: "[")
            .replacingOccurrences(of: "）", with: "]")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        var scheme = "http"
        if host.hasPrefix("https://") {
            scheme = "https"
            host = String(host.dropFirst(8))
        } else if host.hasPrefix("http://") {
            host = String(host.dropFirst(7))
        }
        if host.contains(":"), !host.contains("[") { host = "[" + host + "]" }
        let method = (body["method"] as? String) ?? "GET"
        let payload = (body["body"] as? String) ?? ""

        let urlString = path.hasPrefix("http") ? path : (scheme + "://" + host + path)
        guard let url = URL(string: urlString) else {
            DispatchQueue.main.async { [weak self] in
                let js = "__cpeHostDone(\(id.intValue), false, \(ApiBridge.jsString("地址无法解析，请检查设备地址格式")));"
                self?.webView?.evaluateJavaScript(js, completionHandler: nil)
            }
            return
        }

        var req = URLRequest(url: url)
        req.httpMethod = method
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.timeoutInterval = 12
        if method != "GET", !payload.isEmpty {
            req.httpBody = payload.data(using: .utf8)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        session.dataTask(with: req) { [weak self] data, _, error in
            guard let self else { return }
            let ok = (error == nil && data != nil)
            let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            DispatchQueue.main.async {
                let js = "__cpeHostDone(\(id.intValue), \(ok ? "true" : "false"), \(ApiBridge.jsString(text)));"
                self.webView?.evaluateJavaScript(js, completionHandler: nil)
            }
        }.resume()
    }

    /// 安全地把 Swift 字符串变成 JS 字符串字面量
    static func jsString(_ s: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [s], options: [])) ?? Data("[\"\"]".utf8)
        var json = String(data: data, encoding: .utf8) ?? "[\"\"]"
        if json.hasPrefix("["), json.hasSuffix("]") {
            json.removeFirst()
            json.removeLast()
        }
        return json
    }
}

// MARK: - 报告保存桥

/// 页面生成的诊断报告通过这里落到 App 的 Documents/Reports，
/// 需要时直接弹出系统分享面板（存储到文件、AirDrop、微信等）。
final class ReportBridge: NSObject, WKScriptMessageHandler {
    weak var webView: WKWebView?

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let name = body["name"] as? String,
              let text  = body["text"] as? String else { return }
        let share = (body["share"] as? Bool) ?? false
        let safeName = name.replacingOccurrences(of: "/", with: "-")

        guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else { return }
        let dir = docs.appendingPathComponent("Reports", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent(safeName)

        var saved = true
        do {
            try text.data(using: .utf8)?.write(to: url, options: .atomic)
        } catch {
            saved = false
        }

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let js = "__cpeReportSaved(\(ApiBridge.jsString(safeName)), \(saved ? "true" : "false"));"
            self.webView?.evaluateJavaScript(js, completionHandler: nil)
            if saved && share { self.presentShare(url) }
        }
    }

    private func presentShare(_ url: URL) {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else { return }
        guard var top = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController else { return }
        while let presented = top.presentedViewController { top = presented }

        let vc = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        if let pop = vc.popoverPresentationController {
            pop.sourceView = top.view
            pop.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.maxY, width: 0, height: 0)
            pop.permittedArrowDirections = []
        }
        top.present(vc, animated: true)
    }
}

// MARK: - WKWebView 包装

struct WebContainer: UIViewRepresentable {
    @Binding var phase: RootView.Phase
    let reloadToken: Int

    func makeCoordinator() -> Coordinator { Coordinator(phase: $phase) }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true

        let bridge = ApiBridge()
        cfg.userContentController.add(bridge, name: "cpeHost")
        context.coordinator.bridge = bridge

        let report = ReportBridge()
        cfg.userContentController.add(report, name: "cpeReport")
        context.coordinator.reportBridge = report

        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.navigationDelegate = context.coordinator
        wv.uiDelegate = context.coordinator
        wv.allowsBackForwardNavigationGestures = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.isOpaque = false
        wv.backgroundColor = UIColor(Palette.bg)
        wv.scrollView.backgroundColor = UIColor(Palette.bg)
        wv.scrollView.bounces = true

        bridge.webView = wv
        report.webView = wv
        context.coordinator.webView = wv
        context.coordinator.loadLocal()
        return wv
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        if context.coordinator.lastToken != reloadToken {
            context.coordinator.lastToken = reloadToken
            context.coordinator.loadLocal()
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var webView: WKWebView?
        var bridge: ApiBridge?
        var reportBridge: ReportBridge?
        var lastToken = 0
        private var phase: Binding<RootView.Phase>

        init(phase: Binding<RootView.Phase>) { self.phase = phase }

        func loadLocal() {
            guard let webView else { return }
            guard let dir = Bundle.main.url(forResource: "www", withExtension: nil) else {
                phase.wrappedValue = .failed("App 内置页面缺失")
                return
            }
            let idx = dir.appendingPathComponent("index.html")
            webView.loadFileURL(idx, allowingReadAccessTo: dir)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            phase.wrappedValue = .ready
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            phase.wrappedValue = .failed(error.localizedDescription)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            phase.wrappedValue = .failed(error.localizedDescription)
        }

        // 页面里如果有 target=_blank 或新窗口，仍在当前 WebView 打开
        func webView(_ webView: WKWebView,
                     createWebViewWith configuration: WKWebViewConfiguration,
                     for navigationAction: WKNavigationAction,
                     windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = navigationAction.request.url {
                webView.load(URLRequest(url: url))
            }
            return nil
        }
    }
}

// MARK: - 配色（与 Cell-Z 同一套：墨黑画布 + 薄荷绿主色）

enum Palette {
    static let bg = Color(red: 0.031, green: 0.047, blue: 0.063)   // #080c10
    static let card = Color(red: 0.063, green: 0.094, blue: 0.125) // #101820
    static let ink = Color(red: 0.914, green: 0.941, blue: 0.969)  // #e9f0f7
    static let ink2 = Color(red: 0.490, green: 0.545, blue: 0.600) // #7d8b99
    static let brand = Color(red: 0.000, green: 0.839, blue: 0.561) // #00d68f
    static let brandInk = Color(red: 0.016, green: 0.071, blue: 0.051) // #04120d
}

// MARK: - 加载态

struct LoadingView: View {
    @State private var spin = false

    var body: some View {
        VStack(spacing: 18) {
            ZStack {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(Palette.brand)
                    .frame(width: 64, height: 64)
                    .shadow(color: Palette.brand.opacity(0.32), radius: 14, y: 8)
                Image(systemName: "chart.bar.fill")
                    .font(.system(size: 26, weight: .semibold))
                    .foregroundColor(Palette.brandInk)
            }

            Text("正在启动")
                .font(.system(size: 17, weight: .semibold))
                .foregroundColor(Palette.ink)

            Circle()
                .trim(from: 0, to: 0.28)
                .stroke(Palette.brand, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .frame(width: 22, height: 22)
                .rotationEffect(.degrees(spin ? 360 : 0))
                .animation(.linear(duration: 0.9).repeatForever(autoreverses: false), value: spin)
                .onAppear { spin = true }
        }
        .padding(28)
    }
}

// MARK: - 失败态

struct FailureView: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(Palette.brand)
                    .frame(width: 64, height: 64)
                    .shadow(color: Palette.brand.opacity(0.32), radius: 14, y: 8)
                Image(systemName: "chart.bar.fill")
                    .font(.system(size: 26, weight: .semibold))
                    .foregroundColor(Palette.brandInk)
            }
            .padding(.bottom, 22)

            Text("CPE数据看板")
                .font(.system(size: 24, weight: .bold))
                .foregroundColor(Palette.ink)
                .padding(.bottom, 8)

            Text(message)
                .font(.system(size: 12))
                .foregroundColor(Palette.ink2.opacity(0.75))
                .multilineTextAlignment(.center)
                .lineLimit(3)
                .padding(.horizontal, 40)
                .padding(.bottom, 26)

            Button(action: retry) {
                Text("重试")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundColor(Palette.brandInk)
                    .frame(maxWidth: .infinity)
                    .frame(height: 52)
                    .background(Palette.brand)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .shadow(color: Palette.brand.opacity(0.3), radius: 12, y: 6)
            }
            .padding(.horizontal, 28)
        }
        .padding(.vertical, 30)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Palette.bg)
    }
}
