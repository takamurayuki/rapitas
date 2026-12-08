import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  // NOTE: UIScene ライフサイクル下ではこの時点で FlutterViewController／エンジンが未生成のため、
  // プラグインやチャネルの登録は didInitializeImplicitFlutterEngine で行う（iOS 27 SDK で UIScene 必須）。
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  /// Registers plugins and app-specific channels on the implicit engine once it exists.
  ///
  /// - Parameter engineBridge: Bridge to the implicitly created engine / 暗黙エンジンへの橋渡し
  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    // ホーム画面ウィジェットとショートカットの窓口（lib/services/home_screen_bridge.dart）。
    // NOTE: rootViewController を探さず registrar の messenger を使う（起動経路によらず同じエンジンに届く）
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "RapiHomeScreenChannel") {
      RapiHomeScreenChannel.register(with: registrar.messenger())
    }
  }
}
