import React
import React_RCTAppDelegate
import ReactAppDependencyProvider
import UIKit
import QuartzCore

class SceneDelegate: RCTDefaultReactNativeFactoryDelegate, UIWindowSceneDelegate {
  var window: UIWindow?
  var reactNativeFactory: RCTReactNativeFactory?
  private let damageView = UIView()
  private var damageWork: DispatchWorkItem?
  private var reloadTimer: DispatchSourceTimer?
  private let reloadQueue = DispatchQueue(label: "simuweb.live-reload")
  private var lastReloadToken: String?
  private let liveBundlePath = "/Volumes/SystemRoot/work/rn/index.bundle"
  private let liveTokenPath = "/Volumes/SystemRoot/work/rn/reload.token"

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else {
      return
    }

    dependencyProvider = RCTAppDependencyProvider()
    reactNativeFactory = RCTReactNativeFactory(delegate: self)
    window = UIWindow(windowScene: windowScene)

    #if DEBUG
    let devMenuConfiguration = RCTDevMenuConfiguration(
      devMenuEnabled: true,
      shakeGestureEnabled: true,
      keyboardShortcutsEnabled: true
    )
    reactNativeFactory?.devMenuConfiguration = devMenuConfiguration
    #endif

    reactNativeFactory?.startReactNative(
      withModuleName: "ReactNativeDemo",
      in: window,
      connectionOptions: connectionOptions
    )
    if let w = window {
      damageView.frame = w.bounds
      damageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      damageView.isUserInteractionEnabled = false
      damageView.backgroundColor = .white
      damageView.alpha = 0.001
      w.addSubview(damageView)
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
        self?.forceFullDamage()
      }
    }
    startLiveReloadWatcher()
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    scheduleDamage(after: 0.5)
  }

  private func scheduleDamage(after delay: TimeInterval) {
    damageWork?.cancel()
    let work = DispatchWorkItem { [weak self] in self?.forceFullDamage() }
    damageWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
  }

  // The simulator's software compositor can keep stale pixels after partial
  // CoreAnimation updates. Toggling a nearly transparent full-screen view
  // produces a full-surface damage commit so the new React Native frame lands.
  private func forceFullDamage(followUp: Bool = true) {
    guard damageView.window != nil else { return }
    damageView.alpha = damageView.alpha < 0.002 ? 0.002 : 0.001
    if followUp {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
        self?.forceFullDamage(followUp: false)
      }
    }
  }

  private func startLiveReloadWatcher() {
    lastReloadToken = (try? String(contentsOfFile: liveTokenPath, encoding: .utf8))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    reloadTimer?.setEventHandler {}
    reloadTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: reloadQueue)
    timer.schedule(deadline: .now() + 0.25, repeating: 0.25)
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      guard let raw = try? String(contentsOfFile: self.liveTokenPath, encoding: .utf8) else { return }
      let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !token.isEmpty, token != self.lastReloadToken else { return }
      self.lastReloadToken = token
      NSLog("RN_LIVE_RELOAD token=%@", token)
      DispatchQueue.main.async {
        RCTTriggerReloadCommandListeners("simuweb live reload")
        self.forceFullDamage()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { [weak self] in self?.forceFullDamage() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { [weak self] in self?.forceFullDamage() }
      }
    }
    timer.resume()
    reloadTimer = timer
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    RCTLinkingManager.scene(scene, openURLContexts: URLContexts)
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    RCTLinkingManager.scene(scene, continue: userActivity)
  }

  override func bundleURL() -> URL? {
    if FileManager.default.fileExists(atPath: liveBundlePath) {
      return URL(fileURLWithPath: liveBundlePath)
    }
    #if DEBUG
    return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
    #else
    return Bundle.main.url(forResource: "main", withExtension: "jsbundle")
    #endif
  }
}
