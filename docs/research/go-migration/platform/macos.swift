import AppKit
import WebKit

let page = URL(fileURLWithPath: CommandLine.arguments[1])
let app = NSApplication.shared
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 240),
                      styleMask: [.titled], backing: .buffered, defer: false)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let web = WKWebView(frame: window.contentView!.bounds, configuration: config)
window.contentView = web
window.makeKeyAndOrderFront(nil)
web.loadFileURL(page, allowingReadAccessTo: page)
let timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in
    guard let title = web.title else { return }
    if title == "PASS" {
        print("PASS: Go/WASM rename preparation in macOS WKWebView")
        exit(0)
    }
    if title.hasPrefix("FAIL:") {
        print(title)
        exit(1)
    }
}
let deadline = Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { _ in
    print("FAIL: WKWebView did not finish the probe")
    exit(1)
}
withExtendedLifetime((timer, deadline, window, web)) { app.run() }
