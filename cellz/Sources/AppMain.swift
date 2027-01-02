import SwiftUI
import WebKit
import CoreTelephony
import Darwin

// MARK: - 入口

@main
struct CellZApp: App {
    var body: some Scene {
        WindowGroup {
            RootView()
        }
    }
}

struct RootView: View {
    @State private var phase: Phase = .loading
    @State private var reloadToken = 0

    enum Phase { case loading, ready, failed(String) }

    var body: some View {
        ZStack {
            Color(red: 0.043, green: 0.059, blue: 0.078).ignoresSafeArea()
            WebContainer(phase: $phase, reloadToken: reloadToken).ignoresSafeArea()

            switch phase {
            case .loading: BootView()
            case .failed(let msg):
                FailView(message: msg) {
                    phase = .loading
                    reloadToken += 1
                }
            case .ready: EmptyView()
            }
        }
        .preferredColorScheme(.dark)
    }
}

// MARK: - 设备接口桥（ubus）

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
            .trimmingCharacters(in: .whitespacesAndNewlines)
        var scheme = "http"
        if host.hasPrefix("https://") { scheme = "https"; host = String(host.dropFirst(8)) }
        else if host.hasPrefix("http://") { host = String(host.dropFirst(7)) }
        if host.contains(":"), !host.contains("[") { host = "[" + host + "]" }

        let method = (body["method"] as? String) ?? "GET"
        let payload = (body["body"] as? String) ?? ""
        let urlString = path.hasPrefix("http") ? path : (scheme + "://" + host + path)
        guard let url = URL(string: urlString) else {
            DispatchQueue.main.async { [weak self] in
                let js = "__cpeHostDone(\(id.intValue), false, \(ApiBridge.jsString("设备地址无法解析")));"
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

// MARK: - 系统信息桥（运营商 / 制式 / IP / 设备）

final class SystemBridge: NSObject, WKScriptMessageHandler {
    weak var webView: WKWebView?

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? NSNumber else { return }
        let info = SystemSnapshot.collect()
        let json = (try? JSONSerialization.data(withJSONObject: info, options: []))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        DispatchQueue.main.async { [weak self] in
            let js = "__cpeSystemDone(\(id.intValue), \(ApiBridge.jsString(json)));"
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }
}

enum SystemSnapshot {
    static func collect() -> [String: Any] {
        var out: [String: Any] = [:]

        let dev = UIDevice.current
        out["device"] = dev.model
        out["machine"] = machineName()
        out["ios"] = dev.systemVersion

        let wasEnabled = dev.isBatteryMonitoringEnabled
        dev.isBatteryMonitoringEnabled = true
        let level = dev.batteryLevel
        if !wasEnabled { dev.isBatteryMonitoringEnabled = false }
        out["battery"] = level >= 0 ? Double(level) : -1.0

        let net = CTTelephonyNetworkInfo()
        var tech = ""
        if let map = net.serviceCurrentRadioAccessTechnology {
            for (_, v) in map { tech = techLabel(v); break }
        }
        out["tech"] = tech

        var sims: [[String: Any]] = []
        if #available(iOS 12.0, *) {
            if let map = net.serviceSubscriberCellularProviders {
                for (_, carrier) in map {
                    var one: [String: Any] = [:]
                    one["name"] = carrier.carrierName ?? ""
                    one["mcc"] = carrier.mobileCountryCode ?? ""
                    one["mnc"] = carrier.mobileNetworkCode ?? ""
                    sims.append(one)
                }
            }
        }
        out["sims"] = sims
        out["cellIp"] = ifaceAddress("pdp_ip0") ?? ""
        out["wifiIp"] = ifaceAddress("en0") ?? ""
        return out
    }

    static func techLabel(_ v: String) -> String {
        switch v {
        case CTRadioAccessTechnologyNR, CTRadioAccessTechnologyNRNSA: return "5G"
        case CTRadioAccessTechnologyLTE: return "4G"
        case CTRadioAccessTechnologyWCDMA, CTRadioAccessTechnologyHSDPA,
             CTRadioAccessTechnologyHSUPA, CTRadioAccessTechnologyCDMAEVDORev0: return "3G"
        case CTRadioAccessTechnologyGPRS, CTRadioAccessTechnologyEdge,
             CTRadioAccessTechnologyCDMA1x: return "2G"
        default: return v.isEmpty ? "" : v
        }
    }

    static func machineName() -> String {
        var systemInfo = utsname()
        uname(&systemInfo)
        let mirror = Mirror(reflecting: systemInfo.machine)
        var result = ""
        for child in mirror.children {
            if let v = child.value as? Int8, v != 0 { result.append(Character(UnicodeScalar(UInt8(v)))) }
        }
        return result
    }

    static func ifaceAddress(_ name: String) -> String? {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { return nil }
        defer { freeifaddrs(list) }
        var ptr = first
        var found: String?
        while true {
            let ifa = ptr.pointee
            if let sa = ifa.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) {
                if String(cString: ifa.ifa_name) == name {
                    var buf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                    if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &buf, socklen_t(buf.count), nil, 0, NI_NUMERICHOST) == 0 {
                        found = String(cString: buf)
                    }
                }
            }
            guard let next = ifa.ifa_next else { break }
            ptr = next
        }
        return found
    }
}

// MARK: - WebView

struct WebContainer: UIViewRepresentable {
    @Binding var phase: RootView.Phase
    let reloadToken: Int

    func makeCoordinator() -> Coordinator { Coordinator(phase: $phase) }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true

        let api = ApiBridge()
        cfg.userContentController.add(api, name: "cpeHost")
        context.coordinator.api = api

        let sys = SystemBridge()
        cfg.userContentController.add(sys, name: "cpeSystem")
        context.coordinator.sys = sys

        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.navigationDelegate = context.coordinator
        wv.uiDelegate = context.coordinator
        wv.allowsBackForwardNavigationGestures = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.isOpaque = false
        wv.backgroundColor = UIColor(red: 0.043, green: 0.059, blue: 0.078, alpha: 1)
        wv.scrollView.backgroundColor = wv.backgroundColor
        wv.underPageBackgroundColor = wv.backgroundColor

        api.webView = wv
        sys.webView = wv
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
        var api: ApiBridge?
        var sys: SystemBridge?
        var lastToken = 0
        private var phase: Binding<RootView.Phase>

        init(phase: Binding<RootView.Phase>) { self.phase = phase }

        func loadLocal() {
            guard let webView else { return }
            guard let dir = Bundle.main.url(forResource: "www", withExtension: nil) else {
                phase.wrappedValue = .failed("App 内置页面缺失")
                return
            }
            webView.loadFileURL(dir.appendingPathComponent("index.html"), allowingReadAccessTo: dir)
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

        func webView(_ webView: WKWebView,
                     createWebViewWith configuration: WKWebViewConfiguration,
                     for navigationAction: WKNavigationAction,
                     windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = navigationAction.request.url { webView.load(URLRequest(url: url)) }
            return nil
        }
    }
}

// MARK: - 启动与失败

struct BootView: View {
    @State private var on = false
    var body: some View {
        VStack(spacing: 16) {
            Text("CELL-Z")
                .font(.system(size: 30, weight: .black, design: .rounded))
                .foregroundColor(Color(red: 0, green: 0.82, blue: 0.63))
                .shadow(color: Color(red: 0, green: 0.82, blue: 0.63).opacity(0.35), radius: 16)
            Text("正在读取设备")
                .font(.system(size: 13))
                .foregroundColor(.white.opacity(0.45))
            Circle()
                .trim(from: 0, to: 0.25)
                .stroke(Color(red: 0, green: 0.82, blue: 0.63), style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .frame(width: 20, height: 20)
                .rotationEffect(.degrees(on ? 360 : 0))
                .animation(.linear(duration: 0.9).repeatForever(autoreverses: false), value: on)
                .onAppear { on = true }
        }
    }
}

struct FailView: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 12) {
            Text("CELL-Z")
                .font(.system(size: 26, weight: .black, design: .rounded))
                .foregroundColor(Color(red: 0, green: 0.82, blue: 0.63))
            Text(message)
                .font(.system(size: 12))
                .foregroundColor(.white.opacity(0.5))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 36)
            Button("重试", action: retry)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 26)
                .padding(.vertical, 11)
                .background(Color(red: 0, green: 0.6, blue: 0.47))
                .clipShape(Capsule())
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(red: 0.043, green: 0.059, blue: 0.078))
    }
}
