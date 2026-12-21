import SwiftUI

@main
struct PlaygroundApp: App {
    var body: some Scene {
        WindowGroup {
            PlaygroundView()
        }
    }
}

struct PlaygroundView: View {
    @State private var count = 0
    @State private var favorite = true
    private let colors: [Color] = [
        Color(red: 0.04, green: 0.52, blue: 1.0),
        Color(red: 1.0, green: 0.62, blue: 0.04),
        Color(red: 1.0, green: 0.22, blue: 0.37),
        Color(red: 0.19, green: 0.82, blue: 0.35),
        Color(red: 0.75, green: 0.35, blue: 0.95),
    ]

    var body: some View {
        ZStack {
            NavigationStack {
                VStack(spacing: 20) {
                VStack(spacing: 12) {
                    Text("Counter")
                        .font(.headline)
                        .foregroundStyle(.secondary)
                    Text("Count: \(count)")
                        .font(.system(size: 42, weight: .bold, design: .rounded).monospacedDigit())
                        .accessibilityIdentifier("count")
                    HStack(spacing: 14) {
                        Button {
                            count = max(0, count - 1)
                        } label: {
                            Label("Less", systemImage: "minus")
                        }
                        .buttonStyle(.bordered)
                        Button {
                            count += 1
                        } label: {
                            Label("Add one", systemImage: "plus")
                        }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("addOne")
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(20)
                .background(Color(uiColor: .secondarySystemGroupedBackground))
                .clipShape(RoundedRectangle(cornerRadius: 18))

                VStack(spacing: 14) {
                    Toggle("Favorite", isOn: $favorite)
                        .accessibilityIdentifier("favorite")
                    Divider()
                    HStack {
                        Label("Status", systemImage: "pin.fill")
                        Spacer()
                        Text(favorite ? "Pinned" : "Normal").foregroundStyle(.secondary)
                    }
                    Divider()
                    HStack {
                        Label("Built with Xcode", systemImage: "hammer.fill")
                        Spacer()
                    }
                    Divider()
                    HStack {
                        Label("Runs in the lean iOS host", systemImage: "cpu")
                        Spacer()
                    }
                }
                .padding(20)
                .background(Color(uiColor: .secondarySystemGroupedBackground))
                .clipShape(RoundedRectangle(cornerRadius: 18))

                HStack(spacing: 12) {
                    ForEach(Array(colors.enumerated()), id: \.offset) { _, color in
                        RoundedRectangle(cornerRadius: 10)
                            .fill(color)
                            .frame(height: 44)
                    }
                }
                Spacer()
            }
            .padding(20)
            .background(Color(uiColor: .systemGroupedBackground))
            .navigationTitle("Playground")
            }
            // Force a full-screen damage rect on state changes (see SwiftUIDemo).
            Color.white
                .opacity(0.001 + 0.001 * Double((count + (favorite ? 1 : 0)) % 2))
                .ignoresSafeArea()
                .allowsHitTesting(false)
        }
    }
}
