// screen-watch-capture: list windows and capture one window with ScreenCaptureKit.
// It never activates, raises, clicks or moves anything. Every expected failure is
// a JSON {"status":"unavailable"} on stdout, so callers can tell it from "no event".
//
//   screen-watch-capture list
//   screen-watch-capture capture --window-id N [--expect-bundle ID] [--allow-hidden]
//       [--crop x,y,w,h] [--mask x,y,w,h]... --out FRAME --fingerprint-out FILE
//
// Crop and mask rectangles are fractions of the window, 0 to 1, from its top left.
import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// Decision models reject images outside these sizes and do not resize them.
let maxSide = 1568.0
let minSide = 280.0
let maxImageBytes = 3_500_000
let tileSide = 12

func printJSON(_ value: Any) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print(String(data: data, encoding: .utf8)!)
}

func unavailable(_ reason: String, _ detail: String = "") -> Never {
    printJSON(["status": "unavailable", "reason": reason, "detail": detail])
    exit(0)
}

func die(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func option(_ name: String) -> String? {
    guard let index = CommandLine.arguments.firstIndex(of: name),
        index + 1 < CommandLine.arguments.count
    else { return nil }
    return CommandLine.arguments[index + 1]
}

func options(_ name: String) -> [String] {
    let arguments = CommandLine.arguments
    return arguments.indices.filter { arguments[$0] == name && $0 + 1 < arguments.count }
        .map { arguments[$0 + 1] }
}

func rect(_ text: String) -> CGRect {
    let parts = text.split(separator: ",").compactMap { Double($0) }
    guard parts.count == 4, parts[2] > 0, parts[3] > 0, parts[0] >= 0, parts[1] >= 0,
        parts[0] + parts[2] <= 1.0001, parts[1] + parts[3] <= 1.0001
    else { die("invalid rectangle: \(text)") }
    return CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
}

func isScreenLocked() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    return session["CGSSessionScreenIsLocked"] as? Bool ?? false
}

func shareableContent() async -> SCShareableContent {
    do {
        return try await SCShareableContent.excludingDesktopWindows(
            true, onScreenWindowsOnly: false)
    } catch {
        // -3801 is SCStreamError.userDeclined: Screen Recording is not granted.
        if (error as NSError).code == -3801 {
            unavailable("permission_denied", "Screen Recording is not granted to this process")
        }
        unavailable("capture_failed", error.localizedDescription)
    }
}

func list() async {
    if isScreenLocked() { unavailable("screen_locked") }
    let content = await shareableContent()
    // Untitled windows on this layer are menu bar and service plumbing, not choices.
    let windows = content.windows.filter {
        $0.windowLayer == 0 && $0.frame.width > 1 && !($0.title ?? "").isEmpty
    }
    printJSON([
        "status": "ok",
        "windows": windows.map {
            [
                "windowId": Int($0.windowID),
                "bundleId": $0.owningApplication?.bundleIdentifier ?? "",
                "app": $0.owningApplication?.applicationName ?? "",
                "title": $0.title ?? "",
                "width": Int($0.frame.width),
                "height": Int($0.frame.height),
                "onScreen": $0.isOnScreen,
            ] as [String: Any]
        },
    ])
}

func encoded(_ image: CGImage) -> (data: Data, mime: String) {
    func encode(_ type: UTType, _ properties: [CFString: Any]) -> Data {
        let data = NSMutableData()
        guard
            let destination = CGImageDestinationCreateWithData(
                data, type.identifier as CFString, 1, nil)
        else { die("cannot create \(type.identifier) encoder") }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { die("cannot encode frame") }
        return data as Data
    }
    let png = encode(.png, [:])
    if png.count <= maxImageBytes { return (png, "image/png") }
    return (encode(.jpeg, [kCGImageDestinationLossyCompressionQuality: 0.8]), "image/jpeg")
}

/// Mean colour of each tile. A small badge moves its tile's mean a long way, where a
/// whole-window perceptual hash would not move at all.
func fingerprint(_ pixels: [UInt8], width: Int, height: Int) -> (Data, Int, Int) {
    let tilesX = (width + tileSide - 1) / tileSide
    let tilesY = (height + tileSide - 1) / tileSide
    var out = Data(count: tilesX * tilesY * 3)
    for tileY in 0..<tilesY {
        for tileX in 0..<tilesX {
            var sum = [0, 0, 0]
            var count = 0
            for y in (tileY * tileSide)..<min(height, (tileY + 1) * tileSide) {
                for x in (tileX * tileSide)..<min(width, (tileX + 1) * tileSide) {
                    let offset = (y * width + x) * 4
                    for channel in 0..<3 { sum[channel] += Int(pixels[offset + channel]) }
                    count += 1
                }
            }
            for channel in 0..<3 {
                out[(tileY * tilesX + tileX) * 3 + channel] = UInt8(sum[channel] / count)
            }
        }
    }
    return (out, tilesX, tilesY)
}

func capture(
    windowID: CGWindowID, expectedBundle: String?, allowHidden: Bool, crop: CGRect?,
    masks: [CGRect],
    out: String, fingerprintOut: String
) async throws {
    if isScreenLocked() { unavailable("screen_locked") }
    let content = await shareableContent()
    guard let window = content.windows.first(where: { $0.windowID == windowID }) else {
        unavailable("window_gone", "no window with id \(windowID)")
    }
    if let expectedBundle, window.owningApplication?.bundleIdentifier != expectedBundle {
        unavailable("window_mismatch", "window \(windowID) belongs to another app now")
    }
    // Most apps stop painting a minimized window, or one on another Space. Only the
    // caller knows if this app keeps going, as Discord's no-throttle window does.
    guard window.isOnScreen || allowHidden else {
        unavailable("window_not_on_screen", "minimized or on another Space")
    }

    let filter = SCContentFilter(desktopIndependentWindow: window)
    let scale = Double(filter.pointPixelScale)
    let config = SCStreamConfiguration()
    config.width = Int((window.frame.width * scale).rounded())
    config.height = Int((window.frame.height * scale).rounded())
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    var image = try await SCScreenshotManager.captureImage(
        contentFilter: filter, configuration: config)

    if let crop {
        let bounds = CGRect(
            x: crop.minX * Double(image.width), y: crop.minY * Double(image.height),
            width: crop.width * Double(image.width), height: crop.height * Double(image.height))
        guard let cropped = image.cropping(to: bounds.integral) else {
            unavailable("capture_failed", "crop is outside the window")
        }
        image = cropped
    }

    let sourceWidth = Double(image.width)
    let sourceHeight = Double(image.height)
    var fit = min(1, maxSide / max(sourceWidth, sourceHeight))
    if min(sourceWidth, sourceHeight) * fit < minSide { fit = minSide / min(sourceWidth, sourceHeight) }
    guard max(sourceWidth, sourceHeight) * fit <= maxSide else {
        unavailable("crop_unsupported", "crop is too narrow to fit the model's image limits")
    }
    let width = Int((sourceWidth * fit).rounded())
    let height = Int((sourceHeight * fit).rounded())

    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    let flattened: CGImage = pixels.withUnsafeMutableBytes { buffer in
        let context = CGContext(
            data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8,
            bytesPerRow: width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        // Masks go on before anything is hashed or encoded, so masked pixels never leave.
        context.setFillColor(CGColor(gray: 0, alpha: 1))
        // Masks are fractions of the window, and this image may be a crop of it.
        let shown = crop ?? CGRect(x: 0, y: 0, width: 1, height: 1)
        for mask in masks {
            let covered = mask.intersection(shown)
            if covered.isNull { continue }
            let minX = (covered.minX - shown.minX) / shown.width
            let maxY = (covered.maxY - shown.minY) / shown.height
            context.fill(
                CGRect(
                    x: minX * Double(width), y: (1 - maxY) * Double(height),
                    width: covered.width / shown.width * Double(width),
                    height: covered.height / shown.height * Double(height)))
        }
        return context.makeImage()!
    }

    let (tiles, tilesX, tilesY) = fingerprint(pixels, width: width, height: height)
    try tiles.write(to: URL(fileURLWithPath: fingerprintOut))
    let (data, mime) = encoded(flattened)
    try data.write(to: URL(fileURLWithPath: out))
    printJSON([
        "status": "ok", "width": width, "height": height, "mime": mime,
        "tilesX": tilesX, "tilesY": tilesY,
    ])
}

let arguments = CommandLine.arguments
// ScreenCaptureKit asserts without a window server connection, which a bare CLI lacks.
// This connects only: no activation, no Dock icon, no window.
_ = NSApplication.shared
switch arguments.count > 1 ? arguments[1] : "" {
case "list":
    await list()
case "capture":
    guard let id = option("--window-id").flatMap({ CGWindowID($0) }), let out = option("--out"),
        let fingerprintOut = option("--fingerprint-out")
    else { die("usage: screen-watch-capture capture --window-id N --out F --fingerprint-out F") }
    do {
        try await capture(
            windowID: id, expectedBundle: option("--expect-bundle"),
            allowHidden: CommandLine.arguments.contains("--allow-hidden"),
            crop: option("--crop").map(rect), masks: options("--mask").map(rect),
            out: out, fingerprintOut: fingerprintOut)
    } catch {
        unavailable("capture_failed", error.localizedDescription)
    }
default:
    die("usage: screen-watch-capture list | capture ...")
}
