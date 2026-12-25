import UIKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        NSLog("BROWSER_DEMO didFinishLaunching")
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private let damageView = UIView()
    private var pendingDamage: DispatchWorkItem?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let ws = scene as? UIWindowScene else { return }
        UIView.setAnimationsEnabled(false)
        let root = BrowserVC()
        root.onContentChanged = { [weak self] in self?.forceFullDamage() }
        let window = UIWindow(windowScene: ws)
        window.rootViewController = root
        self.window = window
        window.makeKeyAndVisible()

        damageView.frame = window.bounds
        damageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        damageView.isUserInteractionEnabled = false
        damageView.accessibilityElementsHidden = true
        damageView.backgroundColor = .white
        damageView.alpha = 0.001
        window.addSubview(damageView)
        NSLog("BROWSER_DEMO scene willConnect bounds=%.0fx%.0f", window.bounds.size.width, window.bounds.size.height)
    }

    func sceneWillEnterForeground(_ scene: UIScene) { scheduleDamageAfterAttach() }
    func sceneDidBecomeActive(_ scene: UIScene) { scheduleDamageAfterAttach() }

    private func scheduleDamageAfterAttach() {
        pendingDamage?.cancel()
        let refresh = DispatchWorkItem { [weak self] in self?.forceFullDamage() }
        pendingDamage = refresh
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: refresh)
    }

    func sceneWillResignActive(_ scene: UIScene) {
        pendingDamage?.cancel()
        pendingDamage = nil
    }

    private func forceFullDamage(followUp: Bool = true) {
        guard damageView.window != nil else { return }
        pendingDamage?.cancel()
        pendingDamage = nil
        damageView.alpha = damageView.alpha < 0.002 ? 0.002 : 0.001
        if followUp {
            let again = DispatchWorkItem { [weak self] in self?.forceFullDamage(followUp: false) }
            pendingDamage = again
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: again)
        }
    }
}

class BrowserVC: UIViewController, UITextFieldDelegate, URLSessionDelegate {
    let urlField = UITextField()
    lazy var session: URLSession = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
    let goButton = UIButton(type: .custom)
    let statusLabel = UILabel()
    let textView = UITextView()
    var onContentChanged: (() -> Void)?
    var task: URLSessionDataTask?
    var didAutoLoad = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemGroupedBackground

        let title = UILabel(frame: CGRect(x: 20, y: 64, width: 362, height: 36))
        title.text = "Browser Demo"
        title.font = .systemFont(ofSize: 28, weight: .semibold)
        title.accessibilityIdentifier = "title"
        view.addSubview(title)

        urlField.frame = CGRect(x: 20, y: 112, width: 278, height: 40)
        urlField.text = "https://example.com/"
        urlField.borderStyle = .roundedRect
        urlField.autocapitalizationType = .none
        urlField.autocorrectionType = .no
        urlField.spellCheckingType = .no
        urlField.keyboardType = .URL
        urlField.returnKeyType = .go
        urlField.clearButtonMode = .whileEditing
        urlField.font = .systemFont(ofSize: 14)
        urlField.delegate = self
        urlField.accessibilityIdentifier = "url"
        view.addSubview(urlField)

        goButton.frame = CGRect(x: 306, y: 112, width: 76, height: 40)
        goButton.setTitle("Go", for: .normal)
        goButton.setTitleColor(.white, for: .normal)
        goButton.titleLabel?.font = .systemFont(ofSize: 16, weight: .semibold)
        goButton.backgroundColor = .systemBlue
        goButton.layer.cornerRadius = 8
        goButton.accessibilityIdentifier = "go"
        goButton.addTarget(self, action: #selector(goTapped), for: .touchUpInside)
        view.addSubview(goButton)

        statusLabel.frame = CGRect(x: 20, y: 160, width: 362, height: 40)
        statusLabel.text = "Ready — enter a URL and tap Go"
        statusLabel.numberOfLines = 2
        statusLabel.font = .systemFont(ofSize: 13)
        statusLabel.textColor = .secondaryLabel
        statusLabel.accessibilityIdentifier = "status"
        view.addSubview(statusLabel)

        textView.frame = CGRect(x: 20, y: 210, width: 362, height: 620)
        textView.isEditable = false
        textView.isSelectable = true
        textView.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        textView.backgroundColor = .secondarySystemGroupedBackground
        textView.layer.cornerRadius = 10
        textView.textContainerInset = UIEdgeInsets(top: 10, left: 8, bottom: 10, right: 8)
        textView.text = "Fetched page content will appear here."
        textView.accessibilityIdentifier = "content"
        view.addSubview(textView)

        NSLog("BROWSER_DEMO viewDidLoad bounds=%.0fx%.0f", view.bounds.size.width, view.bounds.size.height)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !didAutoLoad {
            didAutoLoad = true
            load(urlString: urlField.text ?? "https://example.com/")
        }
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        textField.resignFirstResponder()
        load(urlString: textField.text ?? "")
        return true
    }

    @objc func goTapped() {
        urlField.resignFirstResponder()
        load(urlString: urlField.text ?? "")
    }

    private func normalize(_ raw: String) -> URL? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { return nil }
        if !s.contains("://") { s = "https://" + s }
        return URL(string: s)
    }

    private func updateStatus(_ text: String, content: String? = nil) {
        statusLabel.text = text
        if let content = content { textView.text = content }
        textView.setContentOffset(.zero, animated: false)
        onContentChanged?()
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        NSLog("BROWSER_DEMO challenge method=%@ host=%@", challenge.protectionSpace.authenticationMethod, challenge.protectionSpace.host)
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = challenge.protectionSpace.serverTrust {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }

    func load(urlString: String) {
        task?.cancel()
        guard let url = normalize(urlString) else {
            updateStatus("Enter a valid URL", content: "No URL to load.")
            return
        }
        urlField.text = url.absoluteString
        updateStatus("Loading \(url.absoluteString)…", content: "")
        NSLog("BROWSER_DEMO load url=%@", url.absoluteString)
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        request.setValue("SimuWeb-BrowserDemo/1.0", forHTTPHeaderField: "User-Agent")
        let current = session.dataTask(with: request) { [weak self] data, response, error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let error = error as NSError? {
                    let msg = "Error: \(error.localizedDescription) (\(error.code))"
                    self.updateStatus(msg, content: error.localizedDescription)
                    NSLog("BROWSER_DEMO error url=%@ err=%@ code=%d", url.absoluteString, error.localizedDescription, error.code)
                    return
                }
                let http = response as? HTTPURLResponse
                let code = http?.statusCode ?? 0
                let bytes = data?.count ?? 0
                let mime = http?.mimeType ?? "unknown"
                var body = "<no body>"
                if let data = data {
                    body = String(data: data, encoding: .utf8) ?? "<\(bytes) binary bytes>"
                }
                let shown = String(body.prefix(30000))
                let status = "HTTP \(code) · \(bytes) bytes · \(mime)"
                self.updateStatus(status, content: shown)
                let snippet = String(shown.prefix(48)).replacingOccurrences(of: "\n", with: " ")
                NSLog("BROWSER_DEMO ok url=%@ status=%d bytes=%d mime=%@ body=%@", url.absoluteString, code, bytes, mime, snippet)
            }
        }
        task = current
        current.resume()
    }
}
