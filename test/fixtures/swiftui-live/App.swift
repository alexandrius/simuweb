import SwiftUI
import UIKit
import Foundation
import Darwin
import CoreImage

struct WeatherView: View {
    let frame: Int

    private let hours = ["Now", "1PM", "2PM", "3PM", "4PM"]
    private let temps = ["72°", "74°", "75°", "74°", "73°"]

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [
                    Color(red: 0.08, green: 0.26, blue: 0.62),
                    Color(red: 0.48, green: 0.75, blue: 0.96),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            VStack(spacing: 4) {
                Text("Cupertino")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundColor(.white)
                Text("\(72 + Int(sin(Double(frame) * 0.04) * 1.5))°")
                    .font(.system(size: 48, weight: .thin))
                    .foregroundColor(.white)
                Text("Sunny")
                    .font(.system(size: 10))
                    .foregroundColor(.white.opacity(0.9))
                Text("H:78°   L:61°")
                    .font(.system(size: 8))
                    .foregroundColor(.white.opacity(0.75))
                HStack(spacing: 5) {
                    ForEach(0..<5) { index in
                        VStack(spacing: 5) {
                            Text(hours[index])
                                .font(.system(size: 7))
                                .foregroundColor(.white.opacity(0.8))
                            Circle()
                                .fill(index < 2 ? Color.yellow : Color.white)
                                .frame(width: 8, height: 8)
                            Text(temps[index])
                                .font(.system(size: 8, weight: .medium))
                                .foregroundColor(.white)
                        }
                        .frame(width: 27, height: 44)
                        .background(Color.white.opacity(0.13))
                        .cornerRadius(6)
                    }
                }
                .padding(.top, 8)
                Spacer()
            }
            .padding(.top, 22)
        }
        .frame(width: 160, height: 240)
    }
}

enum RingError: Error {
    case open(Int32)
    case truncate(Int32)
    case write(Int32)
    case render
}

func pwriteAll(_ fd: Int32, _ data: Data, _ offset: off_t) throws {
    try data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
        guard let base = raw.baseAddress else { return }
        var done = 0
        while done < raw.count {
            let count = pwrite(fd, base.advanced(by: done), raw.count - done, offset + off_t(done))
            if count <= 0 { throw RingError.write(errno) }
            done += count
        }
    }
}

@main
struct SwiftUILive {
    static func main() {
        MainActor.assumeIsolated {
            do {
                try run()
            } catch {
                FileHandle.standardError.write(Data("SWIFTUI_LIVE_ERR \(error)\n".utf8))
                exit(1)
            }
        }
    }

    @MainActor
    static func run() throws {
        let width = 160
        let height = 240
        let bytesPerRow = width * 4
        let slotBytes = ((bytesPerRow * height + 4095) / 4096) * 4096
        let path = ProcessInfo.processInfo.environment["SIMFB_RING"]
            ?? "/Volumes/SystemRoot/work/simfb.ring"
        let requested = ProcessInfo.processInfo.environment["SIMUWEB_SHELL_FRAMES"]
            ?? ProcessInfo.processInfo.environment["SIMUWEB_FRAMES"]
            ?? "900"
        let totalFrames = max(1, Int(requested) ?? 900)

        print("SWIFTUI_LIVE_START frames=\(totalFrames) size=\(width)x\(height)")
        fflush(stdout)

        let fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0o644)
        guard fd >= 0 else { throw RingError.open(errno) }
        defer { close(fd) }

        let ringSize = 4096 + 3 * slotBytes
        guard ftruncate(fd, off_t(ringSize)) == 0 else {
            throw RingError.truncate(errno)
        }

        var header = Data(count: 4096)
        header.withUnsafeMutableBytes { raw in
            let fields = raw.bindMemory(to: UInt32.self)
            fields[0] = 0x52424653
            fields[1] = 2
            fields[2] = 3
            fields[3] = UInt32(slotBytes)
            fields[4] = UInt32(width)
            fields[5] = UInt32(height)
            fields[6] = UInt32(bytesPerRow)
            fields[7] = 0
        }
        try pwriteAll(fd, header, 0)

        var pixels = [UInt8](repeating: 0, count: bytesPerRow * height)
        var sequence: UInt64 = 0
        var distinct = 0
        var lastHash: UInt64 = 0
        let start = Date()
        let ciContext = CIContext(options: [.useSoftwareRenderer: true])

        for index in 0..<totalFrames {
            let renderer = ImageRenderer(content: WeatherView(frame: index))
            renderer.scale = 1
            renderer.proposedSize = ProposedViewSize(width: 160, height: 240)
            renderer.isOpaque = true
            renderer.colorMode = .nonLinear
            guard let sourceImage = renderer.cgImage else {
                throw RingError.render
            }
            if index == 0 {
                print("SWIFTUI_CG \(sourceImage.width)x\(sourceImage.height) bpc=\(sourceImage.bitsPerComponent) bpp=\(sourceImage.bitsPerPixel)")
                if let data = sourceImage.dataProvider?.data {
                    let bytes = data as Data
                    let nonzero = bytes.reduce(0) { $0 + ($1 != 0 ? 1 : 0) }
                    let first = bytes.prefix(16).map { String(format: "%02x", $0) }.joined()
                    print("SWIFTUI_RAW bytes=\(bytes.count) nonzero=\(nonzero) bmi=\(sourceImage.bitmapInfo.rawValue) alpha=\(sourceImage.alphaInfo.rawValue) first=\(first)")
                }
                fflush(stdout)
            }
            let ciImage = CIImage(cgImage: sourceImage)
            var drew = false
            pixels.withUnsafeMutableBytes { raw in
                guard let base = raw.baseAddress else { return }
                ciContext.render(
                    ciImage,
                    toBitmap: base,
                    rowBytes: bytesPerRow,
                    bounds: CGRect(x: 0, y: 0, width: width, height: height),
                    format: .BGRA8,
                    colorSpace: CGColorSpaceCreateDeviceRGB()
                )
                drew = true
            }
            if index == 0 {
                let nonzero = pixels.reduce(0) { $0 + ($1 != 0 ? 1 : 0) }
                print("SWIFTUI_PIXELS drew=\(drew) nonzero=\(nonzero)")
                fflush(stdout)
            }

            var hash: UInt64 = 1469598103934665603
            for offset in stride(from: 0, to: pixels.count, by: 64) {
                hash = (hash ^ UInt64(pixels[offset])) &* 1099511628211
            }
            if hash != lastHash {
                distinct += 1
                lastHash = hash
            }

            sequence = UInt64(index + 1)
            let slot = UInt32(sequence % 3)
            var zero = Data(count: 8)
            zero.withUnsafeMutableBytes { $0.bindMemory(to: UInt64.self)[0] = 0 }
            try pwriteAll(fd, zero, off_t(64 + 32 * Int(slot)))
            try pwriteAll(fd, Data(pixels), off_t(4096 + Int(slot) * slotBytes))

            var meta = Data(count: 32)
            meta.withUnsafeMutableBytes { raw in
                let times = raw.bindMemory(to: UInt64.self)
                times[0] = sequence
                times[1] = UInt64(Date().timeIntervalSince1970 * 1_000_000_000)
            }
            meta.withUnsafeMutableBytes { raw in
                let fields = raw.bindMemory(to: UInt32.self)
                fields[4] = UInt32(width)
                fields[5] = UInt32(height)
                fields[6] = UInt32(bytesPerRow)
                fields[7] = 0
            }
            try pwriteAll(fd, meta, off_t(64 + 32 * Int(slot)))

            var latest = Data(count: 4)
            latest.withUnsafeMutableBytes { $0.bindMemory(to: UInt32.self)[0] = slot }
            try pwriteAll(fd, latest, 40)

            var seqData = Data(count: 8)
            seqData.withUnsafeMutableBytes { $0.bindMemory(to: UInt64.self)[0] = sequence }
            try pwriteAll(fd, seqData, 32)

            if index % 30 == 0 {
                print("SWIFTUI_LIVE_FRAME \(index)")
                fflush(stdout)
            }
            usleep(33_333)
        }

        let seconds = Date().timeIntervalSince(start)
        let fps = Double(totalFrames) / seconds
        print(String(
            format: "SIMUWEB_FPS frames=%d distinct=%d sec=%.1f fps=%.1f tap_ms=0.0",
            totalFrames, distinct, seconds, fps
        ))
        fflush(stdout)
    }
}
