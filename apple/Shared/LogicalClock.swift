struct LogicalClock {
    private let device: String
    private var millis: UInt64 = 0
    private var counter: UInt32 = 0

    init(device: String, last: String = "") {
        self.device = device
        observe(last)
    }

    mutating func tick(_ now: UInt64) -> String {
        if now > millis {
            millis = now
            counter = 0
        } else if counter == 0xffff {
            millis += 1
            counter = 0
        } else {
            counter += 1
        }
        let time = String(millis, radix: 16)
        let sequence = String(counter, radix: 16)
        let timePadding = String(repeating: "0", count: max(0, 12 - time.count))
        let sequencePadding = String(repeating: "0", count: max(0, 4 - sequence.count))
        return "\(timePadding)\(time)-\(sequencePadding)\(sequence)-\(device)"
    }

    mutating func observe(_ stamp: String) {
        let parts = stamp.split(separator: "-", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count >= 2,
              let seenMillis = UInt64(parts[0], radix: 16),
              let seenCounter = UInt32(parts[1], radix: 16),
              (seenMillis, seenCounter) > (millis, counter) else { return }
        millis = seenMillis
        counter = seenCounter
    }

    // Network stamps must sort as plain strings; local clock restoration is more permissive.
    static func valid(_ stamp: String) -> Bool {
        stamp.utf8.count == 30 && stamp.utf8.enumerated().allSatisfy { index, byte in
            if index == 12 || index == 17 { return byte == 45 }
            return (48...57).contains(byte) || (97...102).contains(byte)
        }
    }
}
