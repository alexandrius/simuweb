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
    @State private var showDetail = false
    var body: some View {
        NavigationStack {
            VStack(spacing: 24) {
                Text("SwiftUI Demo")
                    .font(.largeTitle.bold())
                Text("Count: \(count)")
                    .font(.title2)
                    .accessibilityIdentifier("count")
                Button("Increment") { count += 1 }
                    .buttonStyle(.borderedProminent)
                NavigationLink("Open Detail") { DetailView() }
            }
            .padding()
            .navigationTitle("SwiftUI")
        }
    }
}

struct DetailView: View {
    var body: some View {
        VStack(spacing: 16) {
            Text("Second SwiftUI Page").font(.title2)
            Rectangle().fill(.orange).frame(width: 120, height: 120).cornerRadius(20)
        }
        .navigationTitle("Detail")
    }
}
