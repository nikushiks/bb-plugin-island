import Carbon

// A Carbon hot key receives only the one registered chord, without input monitoring.
@MainActor
final class HotKeyManager {
    private var key: EventHotKeyRef?
    private var handler: EventHandlerRef?
    let toggle: () -> Void
    var available: Bool { key != nil }

    init(toggle: @escaping () -> Void) {
        self.toggle = toggle
        var type = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let installed = InstallEventHandler(GetApplicationEventTarget(), { _, event, ref in
            guard let event, let ref else { return OSStatus(eventNotHandledErr) }
            var hotKey = EventHotKeyID()
            let status = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeType),
                                           nil, MemoryLayout<EventHotKeyID>.size, nil, &hotKey)
            guard status == noErr, hotKey.signature == 0x42424953, hotKey.id == 1 else {
                return OSStatus(eventNotHandledErr)
            }
            MainActor.assumeIsolated {
                Unmanaged<HotKeyManager>.fromOpaque(ref).takeUnretainedValue().toggle()
            }
            return noErr
        }, 1, &type, Unmanaged.passUnretained(self).toOpaque(), &handler)
        guard installed == noErr else { return }
        var ref: EventHotKeyRef?
        if RegisterEventHotKey(UInt32(kVK_Space), UInt32(optionKey), EventHotKeyID(signature: 0x42424953, id: 1),
                               GetApplicationEventTarget(), 0, &ref) == noErr {
            key = ref
        }
    }

    func stop() {
        if let key { UnregisterEventHotKey(key) }
        if let handler { RemoveEventHandler(handler) }
        key = nil
        handler = nil
    }
}
