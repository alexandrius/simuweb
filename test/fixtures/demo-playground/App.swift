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
    var body: some View {
        NavigationStack {
            Form {
                Section("Counter") {
                    Stepper(value: $count, in: 0...99) {
                        Text("Count: \(count)")
                            .font(.title3.monospacedDigit())
                            .accessibilityIdentifier("count")
                    }
                    Button("Add one") { count += 1 }
                        .buttonStyle(.borderedProminent)
                }
                Section("Details") {
                    Toggle("Favorite", isOn: $favorite)
                    LabeledContent("Status", value: favorite ? "Pinned" : "Normal")
                    Label("Built with Xcode", systemImage: "hammer.fill")
                    Label("Runs in the lean iOS host", systemImage: "cpu")
                }
                Section {
                    HStack(spacing: 12) {
                        ForEach(Array(["#0a84ff", "#ff9f0a", "#ff375f", "#30d158", "#bf5af2"].enumerated()), id: \.offset) { _, hex in
                            RoundedRectangle(cornerRadius: 10)
                                .fill(Color(hex: hex))
                                .frame(height: 44)
                        }
                    }
                }
            }
            .navigationTitle("Playground")
        }
    }
}

extension Color {
    init(hex: String) {
        let h = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        var v: UInt64 = 0
        Scanner(string: h).scanHexInt64(&v)
        self.init(red: Double((v >> 16) & 0xff) / 255.0, green: Double((v >> 8) & 0xff) / 255.0, blue: Double(v & 0xff) / 255.0)
    }
}
