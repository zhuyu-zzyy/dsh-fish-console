import AppKit
import WebKit
import CryptoKit
import UniformTypeIdentifiers

enum NavigationScope {
    static let sections:Set<String> = ["home","chat","role","pet","active","emotion","memory","agent","qq","system","setup"]
    static let commands:Set<String> = ["show","hide","recall","close","mute","dnd","login","diagnostics","backup",
                                      "restore","import","folder","logs","restart","export","upgrade"]
    static func trusted(_ url: URL?, port:Int) -> Bool {
        guard let u = url, port > 1024, u.scheme == "http", u.host == "127.0.0.1", u.port == port,
              u.user == nil, u.password == nil else { return false }
        return u.path == "/mac" || u.path == "/_app/open"
    }
}

final class ControlCenter: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate,
                           WKScriptMessageHandler, WKDownloadDelegate {
    private let window: NSWindow
    private let web: WKWebView
    private let loading: NSProgressIndicator
    private let message = NSTextField(labelWithString:"")
    private let port: Int
    private let secret: String
    private var entering = false
    private let callback: (String)->Void
    private let onClose: ()->Void
    private var downloads = Set<WKDownload>()
    private let evidence: URL?
    // Fixed, synthetic fixture actions for the separate verification profile only.
    func exercise(_ op:String) {
        guard evidence != nil, web.url?.path == "/mac", NavigationScope.trusted(web.url,port:port),
              window.isVisible else { return }
        if op == "qaClose" { close(); return }
        let names = ["qaHide":"hide","qaShow":"show","qaMute":"mute","qaDnd":"dnd"]
        guard let name = names[op] else { return }
        let script = """
        const button = Array.from(document.querySelectorAll('[data-action-mac="' + key + '"]')).find(b=>b.offsetWidth > 0);
        if (button && !button.disabled && button.offsetWidth > 0) { button.click(); return true; }
        return false;
        """
        trace("selected "+name)
        web.callAsyncJavaScript(script,arguments:["key":name],in:nil,in:.page) { [weak self] r in
            if case let .success(found) = r, found as? Bool == true { return }
            self?.trace("button not ready")
        }
    }

    init(port:Int, secret:String, evidence:URL?, action:@escaping (String)->Void, close:@escaping ()->Void) {
        self.port = port
        self.secret = secret
        self.callback = action
        self.onClose = close
        self.evidence = evidence
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.mediaTypesRequiringUserActionForPlayback = .all
        let frame = NSRect(x:0,y:0,width:1080,height:750)
        web = WKWebView(frame:frame,configuration:config)
        window = NSWindow(contentRect:frame, styleMask:[.titled,.resizable,.closable,.miniaturizable],
                          backing:.buffered, defer:false)
        loading = NSProgressIndicator(frame:NSRect(x:522,y:382,width:36,height:36))
        super.init()
        web.uiDelegate = self
        web.navigationDelegate = self
        web.configuration.userContentController.add(self,name:"fish")
        web.allowsBackForwardNavigationGestures = false
        window.title = "小肥鱼 · 控制中心"
        window.titlebarSeparatorStyle = .line
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.contentMinSize = NSSize(width:740,height:525)
        window.delegate = self
        window.center()
        if evidence == nil { window.setFrameAutosaveName("Fish-Control-\(Bundle.main.bundleIdentifier!)") }
        guard let root = window.contentView else { return }
        web.autoresizingMask = [.width,.height]
        root.addSubview(web)
        loading.style = .spinning
        loading.isDisplayedWhenStopped = false
        loading.autoresizingMask = [.minXMargin,.maxXMargin,.minYMargin,.maxYMargin]
        root.addSubview(loading)
        message.frame = NSRect(x:20,y:331,width:1040,height:38)
        message.autoresizingMask = [.width,.minYMargin,.maxYMargin]
        message.alignment = .center
        message.textColor = .secondaryLabelColor
        root.addSubview(message)
    }

    func show(_ section:String) {
        guard NavigationScope.sections.contains(section), !secret.isEmpty else { return }
        if !window.isVisible {
            entering = true
            web.isHidden = true
            loading.startAnimation(nil)
            message.isHidden = false
            message.stringValue = "正在连接小肥鱼…"
            var request = URLRequest(url:URL(string:"http://127.0.0.1:\(port)/_app/open?section=\(section)")!)
            request.setValue(secret,forHTTPHeaderField:"X-Fish-Native")
            request.cachePolicy = .reloadIgnoringLocalCacheData
            web.load(request)
        } else if section != "home" {
            web.load(URLRequest(url:URL(string:"http://127.0.0.1:\(port)/mac?section=\(section)")!))
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
    }

    func close() { window.close() }
    func windowWillClose(_ notification:Notification) {
        web.stopLoading()
        web.configuration.userContentController.removeScriptMessageHandler(forName:"fish")
        web.uiDelegate = nil
        web.navigationDelegate = nil
        downloads.removeAll()
        onClose()
    }

    func webView(_ webView:WKWebView, decidePolicyFor action:WKNavigationAction,
                 decisionHandler:@escaping(WKNavigationActionPolicy)->Void) {
        let url = action.request.url
        if action.shouldPerformDownload, action.sourceFrame.isMainFrame, webView.url?.path == "/mac",
           NavigationScope.trusted(webView.url,port:port),
           url?.absoluteString.hasPrefix("blob:http://127.0.0.1:\(port)/") == true {
            decisionHandler(.download)
            return
        }
        guard action.targetFrame?.isMainFrame == true, NavigationScope.trusted(url,port:port),
              url?.path != "/_app/open" || (entering && action.request.value(forHTTPHeaderField:"X-Fish-Native")==secret) else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView:WKWebView, didFinish navigation:WKNavigation!) {
        guard let url = web.url, NavigationScope.trusted(url,port:port) else { return }
        if url.path == "/_app/open" {
            entering = false
            DispatchQueue.main.asyncAfter(deadline:.now()+5) { [weak self] in
                if self?.web.url?.path == "/_app/open" { self?.failed() }
            }
            return
        }
        loading.stopAnimation(nil)
        message.isHidden = true
        web.isHidden = false
        window.title = web.title ?? "小肥鱼 · 控制中心"
        captureAcceptancePage(url)
    }
    private func failed() {
        loading.stopAnimation(nil)
        web.isHidden = true
        message.isHidden = false
        message.stringValue = "本机连接中断。请关闭窗口，等菜单栏显示已连接后再打开。"
    }
    func webView(_ webView:WKWebView, didFailProvisionalNavigation navigation:WKNavigation!, withError error:Error) {
        if (error as NSError).code != NSURLErrorCancelled { failed() }
    }
    func webView(_ webView:WKWebView, didFail navigation:WKNavigation!,withError error:Error) { failed() }
    func webViewWebContentProcessDidTerminate(_ webView:WKWebView) { failed() }

    // A page cannot authorize a native operation just by posting a string. Require a
    // fresh server MAC over a native nonce, issued only via the bound manager cookie.
    private func trace(_ value:String) {
        if let dir = evidence { try? value.write(to:dir.appendingPathComponent("bridge-stage"),atomically:true,encoding:.utf8) }
    }
    func userContentController(_ userContentController:WKUserContentController,didReceive m:WKScriptMessage) {
        let origin = m.frameInfo.securityOrigin
        trace("request view=\(m.webView === web), main=\(m.frameInfo.isMainFrame), visible=\(window.isVisible), proto=\(origin.protocol), host=\(origin.host), port=\(origin.port), expected=\(port), path=\(web.url?.path ?? "-")")
        guard m.name == "fish", m.webView === web, m.frameInfo.isMainFrame, window.isVisible,
              m.frameInfo.securityOrigin.protocol == "http", m.frameInfo.securityOrigin.host == "127.0.0.1",
              m.frameInfo.securityOrigin.port == port, NavigationScope.trusted(web.url,port:port),
              web.url?.path == "/mac", let name = m.body as? String, NavigationScope.commands.contains(name) else { return }
        trace("origin valid")
        let nonce = UUID().uuidString
        let page = web.url
        let script = """
          const r = await browserFetch('/v1/mac/permit', {
             method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,nonce})
          });
          return r.ok ? (await r.json()).signature : '';
        """
        web.callAsyncJavaScript(script, arguments:["name":name,"nonce":nonce], in:nil, in:.page) { [weak self] result in
            guard let self = self, self.web.url == page, self.window.isVisible else { return }
            guard case let .success(value) = result, let mac = value as? String else {
                if case let .failure(err) = result { self.trace("permit failed: \((err as NSError).code)") }
                self.failed()
                return
            }
            self.trace("permit received")
            let key = SymmetricKey(data:Data(self.secret.utf8))
            let expected = HMAC<SHA256>.authenticationCode(for:Data((name+":"+nonce).utf8),using:key)
            guard Data(expected).base64EncodedString() == mac else { self.failed(); return }
            self.trace("approved "+name)
            self.callback(name)
        }
    }

    func webView(_ webView:WKWebView, runJavaScriptAlertPanelWithMessage text:String,
                 initiatedByFrame frame:WKFrameInfo, completionHandler:@escaping()->Void) {
        let alert = NSAlert()
        alert.messageText = String(text.prefix(500))
        alert.addButton(withTitle:"知道了")
        alert.beginSheetModal(for:window){_ in completionHandler()}
    }

    func webView(_ webView:WKWebView, runJavaScriptConfirmPanelWithMessage text:String,
                 initiatedByFrame frame:WKFrameInfo, completionHandler:@escaping(Bool)->Void) {
        let alert = NSAlert()
        alert.messageText = String(text.prefix(500))
        alert.addButton(withTitle:"确认")
        alert.addButton(withTitle:"取消")
        alert.beginSheetModal(for:window){result in completionHandler(result == .alertFirstButtonReturn)}
    }
    func webView(_ webView:WKWebView,runOpenPanelWith parameters:WKOpenPanelParameters,initiatedByFrame frame:WKFrameInfo,
                 completionHandler:@escaping([URL]?)->Void) {
        guard frame.isMainFrame, NavigationScope.trusted(web.url,port:port), web.url?.path == "/mac" else { completionHandler(nil);return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [UTType(filenameExtension:"fishmemory") ?? .data]
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.beginSheetModal(for:window) { res in completionHandler(res == .OK ? panel.urls : nil) }
    }
    func webView(_ webView:WKWebView,navigationAction:WKNavigationAction,didBecome download:WKDownload) {
        downloads.insert(download)
        download.delegate = self
    }
    func download(_ download:WKDownload,decideDestinationUsing response:URLResponse,suggestedFilename name:String,
                  completionHandler:@escaping(URL?)->Void) {
        guard name.hasSuffix(".fishmemory") else { completionHandler(nil); return }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = URL(fileURLWithPath:name).lastPathComponent
        panel.allowedContentTypes = [UTType(filenameExtension:"fishmemory") ?? .data]
        panel.beginSheetModal(for:window) { res in completionHandler(res == .OK ? panel.url : nil) }
    }
    func downloadDidFinish(_ download:WKDownload) { downloads.remove(download) }
    func download(_ download:WKDownload,didFailWithError error:Error,resumeData:Data?) {
        downloads.remove(download)
        if (error as NSError).code != NSURLErrorCancelled {
            let alert = NSAlert()
            alert.messageText = "未能保存记忆备份，请改用新的文件名重试。"
            alert.beginSheetModal(for:window)
        }
    }

    // This path is only present on a UUID-isolated test profile. Never capture the
    // user's screen or a normal window, and never include secret form values.
    private func captureAcceptancePage(_ url:URL) {
        guard let evidence = evidence, let page = URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems?
            .first(where:{$0.name=="section"})?.value, NavigationScope.sections.contains(page) else { return }
        DispatchQueue.main.asyncAfter(deadline:.now()+1.0) { [weak self] in
            guard let self = self, let current = self.web.url, NavigationScope.trusted(current,port:self.port),
                  current.path == "/mac", URLComponents(url:current,resolvingAgainstBaseURL:false)?.queryItems?
                  .first(where:{$0.name=="section"})?.value == page else { return }
            self.web.takeSnapshot(with:nil) { image,_ in
                if let data = image?.tiffRepresentation,
                   let file = NSBitmapImageRep(data:data)?.representation(using:.png,properties:[:]) {
                    try? file.write(to:evidence.appendingPathComponent(page+".png"),options:.atomic)
                }
            }
        }
    }
}

