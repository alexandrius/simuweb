import UIKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        NSLog("ANIM_DEMO didFinishLaunching")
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
    private weak var animationVC: AnimationViewController?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let ws = scene as? UIWindowScene else { return }
        UIView.setAnimationsEnabled(false)
        let vc = AnimationViewController()
        animationVC = vc
        let window = UIWindow(windowScene: ws)
        window.rootViewController = vc
        window.backgroundColor = .black
        self.window = window
        window.makeKeyAndVisible()
        NSLog("ANIM_DEMO scene willConnect bounds=%.0fx%.0f", window.bounds.size.width, window.bounds.size.height)
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        animationVC?.setSceneActive(true)
        NSLog("ANIM_DEMO sceneDidBecomeActive")
    }

    func sceneWillResignActive(_ scene: UIScene) {
        animationVC?.setSceneActive(false)
        NSLog("ANIM_DEMO sceneWillResignActive")
    }
}

class AnimationViewController: UIViewController {
    private let rootLayer = CALayer()
    private let titleLabel = UILabel()
    private let subtitleLabel = UILabel()
    private let pauseButton = UIButton(type: .custom)
    private var builtSize = CGSize.zero
    private var sceneActive = false
    private var userPaused = false
    private var treePaused = false
    private var needsAnimationRebuild = false

    private let palette: [UIColor] = [
        UIColor(red: 0.24, green: 0.82, blue: 1.00, alpha: 1),
        UIColor(red: 0.55, green: 0.45, blue: 1.00, alpha: 1),
        UIColor(red: 1.00, green: 0.32, blue: 0.68, alpha: 1),
        UIColor(red: 1.00, green: 0.66, blue: 0.20, alpha: 1),
        UIColor(red: 0.35, green: 1.00, blue: 0.68, alpha: 1),
    ]

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.02, green: 0.03, blue: 0.07, alpha: 1)

        rootLayer.frame = view.bounds
        rootLayer.masksToBounds = true
        view.layer.addSublayer(rootLayer)

        titleLabel.text = "GPU Animation"
        titleLabel.textColor = .white
        titleLabel.font = .systemFont(ofSize: 30, weight: .bold)
        titleLabel.textAlignment = .center
        titleLabel.accessibilityIdentifier = "animationTitle"
        view.addSubview(titleLabel)

        subtitleLabel.text = "CoreAnimation layers · GPU compositor"
        subtitleLabel.textColor = UIColor(white: 1, alpha: 0.66)
        subtitleLabel.font = .systemFont(ofSize: 14, weight: .medium)
        subtitleLabel.textAlignment = .center
        subtitleLabel.numberOfLines = 2
        subtitleLabel.accessibilityIdentifier = "animationStatus"
        view.addSubview(subtitleLabel)

        pauseButton.setTitle("Pause Animation", for: .normal)
        pauseButton.setTitleColor(.white, for: .normal)
        pauseButton.titleLabel?.font = .systemFont(ofSize: 16, weight: .semibold)
        pauseButton.backgroundColor = UIColor(white: 1, alpha: 0.12)
        pauseButton.layer.cornerRadius = 23
        pauseButton.layer.borderWidth = 1
        pauseButton.layer.borderColor = UIColor(white: 1, alpha: 0.28).cgColor
        pauseButton.accessibilityIdentifier = "toggleAnimation"
        pauseButton.addTarget(self, action: #selector(togglePause), for: .touchUpInside)
        view.addSubview(pauseButton)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let size = view.bounds.size
        if size.width > 0, size.height > 0, size != builtSize {
            builtSize = size
            rootLayer.frame = CGRect(origin: .zero, size: size)
            buildScene(size: size)
            if treePaused { setLayerTreePaused(true) }
        }
        let w = size.width
        titleLabel.frame = CGRect(x: 20, y: 92, width: w - 40, height: 40)
        subtitleLabel.frame = CGRect(x: 20, y: 136, width: w - 40, height: 40)
        pauseButton.frame = CGRect(x: (w - 190) / 2, y: size.height - 128, width: 190, height: 46)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        setSceneActive(true)
    }

    func setSceneActive(_ active: Bool) {
        if active && needsAnimationRebuild {
            // CoreAnimation drops layer animations while the scene is in the
            // background. Restore a running root clock and re-add the scene's
            // animations before applying the user's Pause state.
            needsAnimationRebuild = false
            rootLayer.speed = 1
            rootLayer.timeOffset = 0
            rootLayer.beginTime = 0
            if builtSize.width > 0 && builtSize.height > 0 {
                buildScene(size: builtSize)
            }
            treePaused = false
        } else if !active {
            needsAnimationRebuild = true
        }
        sceneActive = active
        applyPausedState()
    }

    @objc private func togglePause() {
        userPaused.toggle()
        applyPausedState()
        let title = userPaused ? "Resume Animation" : "Pause Animation"
        pauseButton.setTitle(title, for: .normal)
        subtitleLabel.text = userPaused
            ? "Paused · animation clock frozen"
            : "CoreAnimation layers · GPU compositor"
        NSLog("ANIM_DEMO %@", userPaused ? "paused" : "resumed")
    }

    private func applyPausedState() {
        let shouldPause = !sceneActive || userPaused
        if shouldPause == treePaused { return }
        treePaused = shouldPause
        setLayerTreePaused(shouldPause)
    }

    private func setLayerTreePaused(_ paused: Bool) {
        // Pause and resume the root layer's local clock. Child layers inherit
        // that clock, so walking/tweaking every sublayer (or resetting
        // beginTime without compensating for the paused interval) can leave
        // their repeating animations stuck after returning to the app.
        let now = CACurrentMediaTime()
        if paused {
            let pausedTime = rootLayer.convertTime(now, from: nil)
            rootLayer.speed = 0
            rootLayer.timeOffset = pausedTime
        } else {
            let pausedTime = rootLayer.timeOffset
            rootLayer.speed = 1
            rootLayer.timeOffset = 0
            rootLayer.beginTime = 0
            let sincePause = rootLayer.convertTime(now, from: nil) - pausedTime
            rootLayer.beginTime = sincePause
        }
    }

    private func buildScene(size: CGSize) {
        rootLayer.sublayers?.forEach { $0.removeFromSuperlayer() }
        let w = size.width
        let h = size.height
        let center = CGPoint(x: w / 2, y: h * 0.42)

        rootLayer.backgroundColor = UIColor(red: 0.035, green: 0.045, blue: 0.12, alpha: 1).cgColor

        // Soft pulsing halo behind the orbits.
        let halo = CALayer()
        halo.bounds = CGRect(x: 0, y: 0, width: 190, height: 190)
        halo.position = center
        halo.cornerRadius = 95
        halo.backgroundColor = UIColor(red: 0.28, green: 0.34, blue: 0.96, alpha: 0.22).cgColor
        rootLayer.addSublayer(halo)
        halo.add(pulseAnimation(from: 0.86, to: 1.14, duration: 3.4, offset: 0), forKey: "halo")

        // Slowly rotating rounded frame.
        let frame = CALayer()
        frame.bounds = CGRect(x: 0, y: 0, width: 236, height: 236)
        frame.position = center
        frame.cornerRadius = 58
        frame.borderWidth = 1.5
        frame.borderColor = UIColor(white: 1, alpha: 0.16).cgColor
        frame.backgroundColor = UIColor.clear.cgColor
        rootLayer.addSublayer(frame)
        frame.add(spinAnimation(duration: 18, clockwise: true), forKey: "spin")

        // Inner and outer dot orbits; plain CALayers avoid the CAShapeLayer
        // point-sprite shader path that AirWgsl cannot translate yet.
        let inner = makeDotOrbit(center: center, radius: 74, count: 4,
                                 sizes: [14, 10, 13, 9], colors: palette,
                                 duration: 7.5, clockwise: true, alpha: 1.0)
        rootLayer.addSublayer(inner)
        let outerColors = [palette[1], palette[4], palette[2], palette[0]]
        let outer = makeDotOrbit(center: center, radius: 112, count: 4,
                                 sizes: [8, 6, 9, 7], colors: outerColors,
                                 duration: 12.5, clockwise: false, alpha: 0.82)
        rootLayer.addSublayer(outer)

        let glow = CALayer()
        glow.bounds = CGRect(x: 0, y: 0, width: 86, height: 86)
        glow.position = center
        glow.cornerRadius = 43
        glow.backgroundColor = UIColor(red: 0.24, green: 0.82, blue: 1.0, alpha: 0.34).cgColor
        rootLayer.addSublayer(glow)
        glow.add(pulseAnimation(from: 0.86, to: 1.16, duration: 1.9, offset: 0), forKey: "pulse")

        let core = CALayer()
        core.bounds = CGRect(x: 0, y: 0, width: 46, height: 46)
        core.position = center
        core.cornerRadius = 23
        core.backgroundColor = UIColor(red: 0.86, green: 0.97, blue: 1.0, alpha: 1).cgColor
        rootLayer.addSublayer(core)
        core.add(pulseAnimation(from: 0.92, to: 1.08, duration: 1.3, offset: 0.35), forKey: "pulse")
    }

    private func makeDotOrbit(center: CGPoint, radius: CGFloat, count: Int, sizes: [CGFloat],
                              colors: [UIColor], duration: CFTimeInterval, clockwise: Bool,
                              alpha: CGFloat) -> CALayer {
        let span = radius * 2 + 24
        let orbit = CALayer()
        orbit.bounds = CGRect(x: 0, y: 0, width: span, height: span)
        orbit.position = center
        orbit.anchorPoint = CGPoint(x: 0.5, y: 0.5)
        orbit.backgroundColor = UIColor.clear.cgColor
        let mid = span / 2
        for i in 0..<count {
            let angle = (CGFloat(i) / CGFloat(count)) * .pi * 2
            let size = sizes[i % sizes.count]
            let dot = CALayer()
            dot.bounds = CGRect(x: 0, y: 0, width: size, height: size)
            dot.position = CGPoint(x: mid + cos(angle) * radius, y: mid + sin(angle) * radius)
            dot.cornerRadius = size / 2
            dot.backgroundColor = colors[i % colors.count].withAlphaComponent(alpha).cgColor
            dot.add(pulseAnimation(from: 0.82, to: 1.16,
                                   duration: 1.1 + Double(i) * 0.17,
                                   offset: Double(i) * 0.21), forKey: "twinkle")
            orbit.addSublayer(dot)
        }
        orbit.add(spinAnimation(duration: duration, clockwise: clockwise), forKey: "spin")
        return orbit
    }

    private func spinAnimation(duration: CFTimeInterval, clockwise: Bool) -> CABasicAnimation {
        let spin = CABasicAnimation(keyPath: "transform.rotation.z")
        spin.fromValue = 0
        spin.toValue = CGFloat.pi * 2 * (clockwise ? 1 : -1)
        spin.duration = duration
        spin.repeatCount = .infinity
        spin.timingFunction = CAMediaTimingFunction(name: .linear)
        return spin
    }

    private func pulseAnimation(from: CGFloat, to: CGFloat, duration: CFTimeInterval, offset: CFTimeInterval) -> CABasicAnimation {
        let animation = CABasicAnimation(keyPath: "transform.scale")
        animation.fromValue = from
        animation.toValue = to
        animation.duration = duration
        animation.autoreverses = true
        animation.repeatCount = .infinity
        animation.timeOffset = offset
        animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        return animation
    }
}
