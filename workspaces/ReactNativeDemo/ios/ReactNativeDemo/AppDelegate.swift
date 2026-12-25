import Darwin
import React
import UIKit

@_silgen_name("simuweb_install_fjcvtzs") private func installFJCVTZS()
@_silgen_name("simuweb_install_rn_fixes") private func installRnFixes()

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    installFJCVTZS()
    installRnFixes()
    if dlopen("/Volumes/SystemRoot/work/displaylink.dylib", RTLD_NOW | RTLD_GLOBAL) == nil {
      let err = dlerror()
      NSLog("RN_DISPLAYLINK_FAIL %@", err != nil ? String(cString: err!) : "unknown")
    }
    RCTSetLogFunction { level, source, file, line, message in
      NSLog("RNLOG level=%ld source=%ld file=%@ line=%@ %@", level.rawValue, source.rawValue, file ?? "", line ?? 0, message ?? "")
    }
    return true
  }
}
