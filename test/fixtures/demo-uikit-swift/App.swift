import UIKit
import QuartzCore

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        NSLog("DEMO_UIKIT didFinishLaunching")
        return true
    }
    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let ws = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: ws)
        window.rootViewController = UINavigationController(rootViewController: RootVC())
        self.window = window
        window.makeKeyAndVisible()
        NSLog("DEMO_UIKIT scene willConnect bounds=%.0fx%.0f", window.bounds.size.width, window.bounds.size.height)
    }
}

class RootVC: UIViewController {
    let status = UILabel()
    let box = UIView()
    var taps = 0
    override func viewDidLoad() {
        super.viewDidLoad()
        title = "UIKit Demo"
        view.backgroundColor = .systemGroupedBackground
        status.frame = CGRect(x: 20, y: 150, width: 362, height: 44)
        status.text = "taps: 0"
        status.textAlignment = .center
        status.font = .systemFont(ofSize: 28, weight: .semibold)
        view.addSubview(status)
        box.frame = CGRect(x: 151, y: 220, width: 100, height: 100)
        box.backgroundColor = .systemBlue
        box.layer.cornerRadius = 20
        view.addSubview(box)
        let count = UIButton(type: .system)
        count.frame = CGRect(x: 60, y: 360, width: 130, height: 50)
        count.setTitle("Tap +1", for: .normal)
        count.titleLabel?.font = .systemFont(ofSize: 20, weight: .medium)
        count.addTarget(self, action: #selector(tapCounter), for: .touchUpInside)
        view.addSubview(count)
        let next = UIButton(type: .system)
        next.frame = CGRect(x: 212, y: 360, width: 130, height: 50)
        next.setTitle("Push Page", for: .normal)
        next.titleLabel?.font = .systemFont(ofSize: 20, weight: .medium)
        next.addTarget(self, action: #selector(pushPage), for: .touchUpInside)
        view.addSubview(next)
        let hint = UILabel(frame: CGRect(x: 20, y: 440, width: 362, height: 60))
        hint.text = "Real UIKit app running in restored iOS simulator"
        hint.textAlignment = .center
        hint.numberOfLines = 2
        hint.textColor = .secondaryLabel
        view.addSubview(hint)
        NSLog("DEMO_UIKIT viewDidLoad bounds=%.0fx%.0f", view.bounds.size.width, view.bounds.size.height)
    }
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        let a = CABasicAnimation(keyPath: "transform.rotation.z")
        a.fromValue = 0
        a.toValue = Double.pi * 2
        a.duration = 6.0
        a.repeatCount = .greatestFiniteMagnitude
        box.layer.add(a, forKey: "spin")
    }
    @objc func tapCounter() {
        taps += 1
        status.text = "taps: \(taps)"
        box.backgroundColor = (taps % 2 == 1) ? .systemGreen : .systemBlue
        NSLog("DEMO_UIKIT tap taps=%d", taps)
    }
    @objc func pushPage() {
        let vc = UIViewController()
        vc.title = "Second Page"
        vc.view.backgroundColor = .systemBackground
        let l = UILabel(frame: CGRect(x: 20, y: 180, width: 362, height: 60))
        l.text = "Pushed second page"
        l.textAlignment = .center
        l.font = .systemFont(ofSize: 26, weight: .medium)
        vc.view.addSubview(l)
        navigationController?.pushViewController(vc, animated: true)
        NSLog("DEMO_UIKIT push")
    }
}
