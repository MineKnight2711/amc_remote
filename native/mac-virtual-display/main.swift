// swiftdesk-vdisplay: a virtual screen shaped like the viewer's monitor, for the length of a session.
//
//   swiftdesk-vdisplay <width> <height> <refreshHz> [--hidpi] [--no-mirror]
//
// Creates a virtual display (private CGVirtualDisplay API, like BetterDisplay / DeskPad) with that pixel
// size and refresh rate, makes it the main display and has every other display mirror it, so all windows
// stay visible on the one desktop the viewer sees. Prints one JSON line when ready, then holds the
// display until stdin closes (SwiftDesk exited or crashed), a "quit" line, or SIGTERM/SIGINT/SIGHUP.
//
// Display changes are made "for this app only": macOS undoes them by itself when this process ends,
// however it ends, and the virtual display disappears with it.

import Foundation
import CoreGraphics

setvbuf(stdout, nil, _IOLBF, 0)

func emit(_ fields: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(fields),
          let data = try? JSONSerialization.data(withJSONObject: fields),
          let line = String(data: data, encoding: .utf8) else { return }
    print(line)
    fflush(stdout)
}

func fail(_ message: String) -> Never {
    emit(["ok": false, "error": message])
    exit(1)
}

/// Runs the main run loop (which also drains the main dispatch queue the display reports on).
func spin(_ seconds: Double) {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: seconds))
}

func onlineDisplays() -> [CGDirectDisplayID] {
    var count: UInt32 = 0
    guard CGGetOnlineDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetOnlineDisplayList(count, &ids, &count) == .success else { return [] }
    return Array(ids.prefix(Int(count)))
}

func displayModes(_ display: CGDirectDisplayID) -> [CGDisplayMode] {
    let options = [kCGDisplayShowDuplicateLowResolutionModes as String: true] as CFDictionary
    return (CGDisplayCopyAllDisplayModes(display, options) as? [CGDisplayMode]) ?? []
}

// ---- Arguments ----
let args = CommandLine.arguments
let flags = Set(args.dropFirst().filter { $0.hasPrefix("--") })
let numbers = args.dropFirst().filter { !$0.hasPrefix("--") }
guard numbers.count >= 3,
      let width = UInt(numbers[0]), let height = UInt(numbers[1]), let hz = Double(numbers[2]),
      width >= 640, width <= 7680, height >= 480, height <= 4320, hz >= 24, hz <= 240 else {
    fail("usage: swiftdesk-vdisplay <width> <height> <refreshHz> [--hidpi] [--no-mirror]")
}
let hiDPI = flags.contains("--hidpi")
let mirrorOthers = !flags.contains("--no-mirror")

let displaysBefore = onlineDisplays()

// ---- Create the display ----
let descriptor = CGVirtualDisplayDescriptor()
descriptor.setDispatchQueue(DispatchQueue.main)
descriptor.name = "SwiftDesk"
descriptor.maxPixelsWide = UInt32(width)
descriptor.maxPixelsHigh = UInt32(height)
// Physical size macOS derives its default scaling from: ~109 PPI, a 27" 1440p monitor
let mmPerPixel = 25.4 / 109.0
descriptor.sizeInMillimeters = CGSize(width: Double(width) * mmPerPixel, height: Double(height) * mmPerPixel)
descriptor.vendorID = 0x5344 // "SD"
descriptor.productID = 0x0120
descriptor.serialNum = 0x0001

guard let display = CGVirtualDisplay(descriptor: descriptor) else {
    fail("could not create the virtual display (CGVirtualDisplay unavailable on this macOS?)")
}
let displayID = display.displayID
if displayID == 0 { fail("the virtual display got no display id") }

let settings = CGVirtualDisplaySettings()
settings.hiDPI = hiDPI ? 1 : 0
var modes = [CGVirtualDisplayMode(width: width, height: height, refreshRate: CGFloat(hz))]
if abs(hz - 60) >= 1 {
    // Fallback the system can still pick if it refuses the higher rate
    modes.append(CGVirtualDisplayMode(width: width, height: height, refreshRate: 60))
}
settings.modes = modes
if !display.apply(settings) { fail("the virtual display refused its modes (applySettings)") }

var waited = 0.0
while !onlineDisplays().contains(displayID) && waited < 5 {
    spin(0.05)
    waited += 0.05
}
if !onlineDisplays().contains(displayID) { fail("the virtual display did not come online") }

// ---- Pick the exact mode: viewer's pixels, 1x (or 2x for --hidpi), the asked refresh rate ----
let pointScale = hiDPI ? 2 : 1
let samePixels = displayModes(displayID).filter { $0.pixelWidth == Int(width) && $0.pixelHeight == Int(height) }
let sameScale = samePixels.filter { $0.width * pointScale == $0.pixelWidth }
let pool = sameScale.isEmpty ? samePixels : sameScale
let chosenMode = pool.first(where: { abs($0.refreshRate - hz) < 1 }) ?? pool.max(by: { $0.refreshRate < $1.refreshRate })

// ---- Main display, every other display mirrors it ----
let mirrored: [CGDirectDisplayID] = mirrorOthers ? displaysBefore.filter({ $0 != displayID }) : []

func configure(mirror: Bool, scope: CGConfigureOption) -> CGError {
    var configRef: CGDisplayConfigRef?
    let begin = CGBeginDisplayConfiguration(&configRef)
    guard begin == .success, let config = configRef else { return begin }
    if let mode = chosenMode {
        _ = CGConfigureDisplayWithDisplayMode(config, displayID, mode, nil)
    }
    // The display at (0, 0) is the main one: menu bar, Dock and new windows go there
    _ = CGConfigureDisplayOrigin(config, displayID, 0, 0)
    if mirror {
        for other in mirrored {
            _ = CGConfigureDisplayMirrorOfDisplay(config, other, displayID)
        }
    }
    // A failed completion has already discarded the configuration
    return CGCompleteDisplayConfiguration(config, scope)
}

var scope = "app"
var mirrorActive = !mirrored.isEmpty
var configError = configure(mirror: mirrorActive, scope: .forAppOnly)
if configError != .success && mirrorActive {
    // Some setups refuse an app-only mirror: hold it for the session and undo it on exit instead
    configError = configure(mirror: true, scope: .forSession)
    if configError == .success {
        scope = "session"
    } else {
        mirrorActive = false
        configError = configure(mirror: false, scope: .forAppOnly)
    }
}
spin(0.4)

func undoSessionMirror() {
    guard scope == "session", mirrorActive else { return }
    var configRef: CGDisplayConfigRef?
    guard CGBeginDisplayConfiguration(&configRef) == .success, let config = configRef else { return }
    for other in mirrored {
        _ = CGConfigureDisplayMirrorOfDisplay(config, other, CGDirectDisplayID(0))
    }
    _ = CGCompleteDisplayConfiguration(config, .forSession)
}

let currentMode = CGDisplayCopyDisplayMode(displayID)
emit([
    "ok": true,
    "displayId": displayID,
    "width": CGDisplayPixelsWide(displayID),
    "height": CGDisplayPixelsHigh(displayID),
    "pointsWidth": currentMode?.width ?? 0,
    "hz": currentMode?.refreshRate ?? 0,
    "requestedHz": hz,
    "modeFound": chosenMode != nil,
    "mirrored": mirrorActive ? mirrored : [CGDirectDisplayID](),
    "scope": scope,
    "configError": Int(configError.rawValue),
])

// ---- Hold until told to go ----
func shutdown() -> Never {
    undoSessionMirror()
    emit(["event": "exit"])
    exit(0)
}

for sig in [SIGTERM, SIGINT, SIGHUP] {
    _ = signal(sig, SIG_IGN)
}
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT, SIGHUP] {
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    source.setEventHandler { shutdown() }
    source.resume()
    signalSources.append(source)
}

Thread {
    // stdin is SwiftDesk's pipe: it closes when SwiftDesk exits or crashes
    while let line = readLine() {
        if line.trimmingCharacters(in: .whitespacesAndNewlines) == "quit" { break }
    }
    DispatchQueue.main.async { shutdown() }
}.start()

// A timer keeps the run loop alive (an empty run loop returns at once)
let keepAlive = Timer(timeInterval: 3600, repeats: true) { _ in
    _ = display.displayID
}
RunLoop.main.add(keepAlive, forMode: .default)
while true {
    _ = RunLoop.main.run(mode: .default, before: .distantFuture)
}
