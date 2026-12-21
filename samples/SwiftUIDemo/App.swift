import SwiftUI

@main
struct SwiftUIDemoApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}

struct ContentView: View {
    @State private var count = 0
    @State private var nudge = 0
    @State private var showDetail = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            NavigationStack {
                Group {
                    if showDetail {
                        DetailView(onBack: { showDetail = false })
                    } else {
                        VStack(spacing: 24) {
                            Text("SwiftUI Demo")
                                .font(.largeTitle.bold())
                            Text("Count: \(count)")
                                .font(.title2)
                                .accessibilityIdentifier("count")
                            Button("Increment") { count += 1 }
                                .buttonStyle(.borderedProminent)
                                .accessibilityIdentifier("increment")
                            Button("Open Detail") { showDetail = true }
                                .padding(.vertical, 10)
                                .contentShape(Rectangle())
                                .accessibilityIdentifier("openDetail")
                        }
                        .padding()
                    }
                }
                .navigationTitle("SwiftUI")
            }
            // Force a full-screen damage rect on every state change: the lean
            // host's software display compositor does not preserve unchanged
            // pixels on partial SwiftUI updates.
            Color.white
                .opacity(0.001 + 0.001 * Double((count + nudge + (showDetail ? 1 : 0)) % 2))
                .ignoresSafeArea()
                .allowsHitTesting(false)
        }
        .onAppear { scheduleNudge(after: 1.2) }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { scheduleNudge(after: 1.2) }
        }
        .onChange(of: count) { _, _ in
            // Second composite after the button's press animation settles.
            scheduleNudge(after: 0.4)
        }
        .onChange(of: showDetail) { _, _ in
            // Swap the page with no navigation transition; composite immediately
            // and once more after the button's press animation settles.
            scheduleNudge(after: 0.08)
            scheduleNudge(after: 0.45)
        }
    }

    private func scheduleNudge(after delay: Double) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { nudge += 1 }
    }
}

struct DetailView: View {
    var onBack: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            Text("Second SwiftUI Page")
                .font(.title2)
            Rectangle()
                .fill(.orange)
                .frame(width: 120, height: 120)
                .cornerRadius(20)
            Button("Back") { onBack() }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("back")
        }
    }
}
