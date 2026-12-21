import UIKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        NSLog("DEMO_UIKIT didFinishLaunching")
        return true
    }

    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate, UINavigationControllerDelegate {
    var window: UIWindow?
    private let damageView = UIView()
    private var pendingDamage: DispatchWorkItem?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let ws = scene as? UIWindowScene else { return }
        // Keep this demo's push, back and button updates immediate: animated
        // transitions are slow on the lean host's software compositor.
        UIView.setAnimationsEnabled(false)
        let root = RootVC()
        root.onContentChanged = { [weak self] in self?.forceFullDamage() }
        let navigation = UINavigationController(rootViewController: root)
        navigation.delegate = self
        let window = UIWindow(windowScene: ws)
        window.rootViewController = navigation
        self.window = window
        window.makeKeyAndVisible()

        // Above the navigation controller so it covers the navigation bar and
        // stays attached across pushes and pops.
        damageView.frame = window.bounds
        damageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        damageView.isUserInteractionEnabled = false
        damageView.accessibilityElementsHidden = true
        damageView.backgroundColor = .white
        damageView.alpha = 0.001
        window.addSubview(damageView)
        NSLog("DEMO_UIKIT scene willConnect bounds=%.0fx%.0f", window.bounds.size.width, window.bounds.size.height)
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        scheduleDamageAfterAttach()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        NSLog("DEMO_UIKIT sceneDidBecomeActive")
        scheduleDamageAfterAttach()
    }

    private func scheduleDamageAfterAttach() {
        pendingDamage?.cancel()
        // The guest scene can become active before the host attaches it.
        let refresh = DispatchWorkItem { [weak self] in self?.forceFullDamage() }
        pendingDamage = refresh
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: refresh)
    }

    func sceneWillResignActive(_ scene: UIScene) {
        NSLog("DEMO_UIKIT sceneWillResignActive")
        pendingDamage?.cancel()
        pendingDamage = nil
    }

    func navigationController(_ navigationController: UINavigationController, didShow viewController: UIViewController, animated: Bool) {
        forceFullDamage()
        NSLog("DEMO_UIKIT showed %@", viewController.title ?? "")
    }

    private func forceFullDamage(followUp: Bool = true) {
        guard damageView.window != nil else { return }
        pendingDamage?.cancel()
        pendingDamage = nil
        damageView.alpha = damageView.alpha < 0.002 ? 0.002 : 0.001
        if followUp {
            // A delayed second composite cleans up frames published by UIKit's
            // own button/highlight updates after the first full-screen redraw.
            let again = DispatchWorkItem { [weak self] in self?.forceFullDamage(followUp: false) }
            pendingDamage = again
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: again)
        }
    }
}

class RootVC: UIViewController {
    let status = UILabel()
    let box = UIView()
    var onContentChanged: (() -> Void)?
    var taps = 0

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "UIKit Demo"
        view.backgroundColor = .systemGroupedBackground

        status.frame = CGRect(x: 20, y: 150, width: 362, height: 44)
        status.text = "taps: 0"
        status.textAlignment = .center
        status.font = .systemFont(ofSize: 28, weight: .semibold)
        status.accessibilityIdentifier = "taps"
        view.addSubview(status)

        box.frame = CGRect(x: 151, y: 220, width: 100, height: 100)
        box.backgroundColor = .systemBlue
        box.layer.cornerRadius = 20
        view.addSubview(box)

        let count = UIButton(type: .custom)
        count.frame = CGRect(x: 60, y: 360, width: 130, height: 50)
        count.setTitle("Tap +1", for: .normal)
        count.setTitleColor(.systemBlue, for: .normal)
        count.titleLabel?.font = .systemFont(ofSize: 20, weight: .medium)
        count.accessibilityIdentifier = "tapPlusOne"
        count.addTarget(self, action: #selector(tapCounter), for: .touchUpInside)
        view.addSubview(count)

        let next = UIButton(type: .custom)
        next.frame = CGRect(x: 212, y: 360, width: 130, height: 50)
        next.setTitle("Push Page", for: .normal)
        next.setTitleColor(.systemBlue, for: .normal)
        next.titleLabel?.font = .systemFont(ofSize: 20, weight: .medium)
        next.accessibilityIdentifier = "pushPage"
        next.addTarget(self, action: #selector(pushPage), for: .touchUpInside)
        view.addSubview(next)

        let hint = UILabel(frame: CGRect(x: 20, y: 440, width: 362, height: 60))
        hint.text = "Real UIKit app running in the lean iOS host"
        hint.textAlignment = .center
        hint.numberOfLines = 2
        hint.textColor = .secondaryLabel
        view.addSubview(hint)

        NSLog("DEMO_UIKIT viewDidLoad bounds=%.0fx%.0f", view.bounds.size.width, view.bounds.size.height)
    }

    @objc func tapCounter() {
        taps += 1
        status.text = "taps: \(taps)"
        box.backgroundColor = (taps % 2 == 1) ? .systemGreen : .systemBlue
        onContentChanged?()
        NSLog("DEMO_UIKIT tap taps=%d", taps)
    }

    @objc func pushPage() {
        let vc = UIViewController()
        vc.title = "Second Page"
        vc.navigationItem.hidesBackButton = true
        vc.view.backgroundColor = .systemBackground
        let l = UILabel(frame: CGRect(x: 20, y: 180, width: 362, height: 60))
        l.text = "Pushed second page"
        l.textAlignment = .center
        l.font = .systemFont(ofSize: 26, weight: .medium)
        vc.view.addSubview(l)

        let back = UIButton(type: .custom)
        back.frame = CGRect(x: 135, y: 290, width: 132, height: 50)
        back.setTitle("Back", for: .normal)
        back.setTitleColor(.systemBlue, for: .normal)
        back.titleLabel?.font = .systemFont(ofSize: 20, weight: .medium)
        back.accessibilityIdentifier = "back"
        back.addTarget(self, action: #selector(popPage), for: .touchUpInside)
        vc.view.addSubview(back)
        navigationController?.pushViewController(vc, animated: false)
        NSLog("DEMO_UIKIT push")
    }

    @objc private func popPage() {
        navigationController?.popViewController(animated: false)
    }
}
