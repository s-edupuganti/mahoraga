import AppKit

/// Fails the trial if anything asks the real Mac for its windows, input, focus or running apps.
/// The linker takes these C names from here before it looks in the system frameworks, so they also
/// catch a default closure of the pinned `Executor` that the trial forgot to replace.
private func trip(_ name: String) -> Never {
    print("Failed: \(name) was called on the real Mac")
    exit(1)
}

@_cdecl("CGWindowListCopyWindowInfo") func fenceWindows() { trip("CGWindowListCopyWindowInfo") }
@_cdecl("CGEventCreate") func fenceEvent() { trip("CGEventCreate") }
@_cdecl("CGEventCreateKeyboardEvent") func fenceKeyEvent() { trip("CGEventCreateKeyboardEvent") }
@_cdecl("CGEventCreateMouseEvent") func fenceMouseEvent() { trip("CGEventCreateMouseEvent") }
@_cdecl("CGEventPost") func fencePost() { trip("CGEventPost") }
@_cdecl("CGEventPostToPid") func fencePostToPid() { trip("CGEventPostToPid") }
@_cdecl("AXIsProcessTrusted") func fenceTrusted() { trip("AXIsProcessTrusted") }
@_cdecl("AXUIElementCreateApplication") func fenceApplication() { trip("AXUIElementCreateApplication") }
@_cdecl("AXUIElementCreateSystemWide") func fenceSystemWide() { trip("AXUIElementCreateSystemWide") }

/// The same for the AppKit classes the executor's defaults use.
func fenceAppKit() {
    let methods: [(AnyClass, String)] = [
        (NSWorkspace.self, "sharedWorkspace"),
        (NSRunningApplication.self, "runningApplicationWithProcessIdentifier:"),
        (NSRunningApplication.self, "runningApplicationsWithBundleIdentifier:"),
        (NSPasteboard.self, "generalPasteboard"),
    ]
    for (type, name) in methods {
        guard let method = class_getClassMethod(type, NSSelectorFromString(name)) else { trip("missing \(name)") }
        let block: @convention(block) (AnyObject) -> AnyObject? = { _ in trip("\(type).\(name)") }
        method_setImplementation(method, imp_implementationWithBlock(block))
    }
}
