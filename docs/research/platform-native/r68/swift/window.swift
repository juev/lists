import Foundation

private struct Input: Decodable {
    let nowUTCms: Int64
    let offsetMinutes: Int?
    let namedZone: String?
    let keep: String
}

private struct Window: Encodable {
    let utcMs: [Int64]
    let civilMinutes: [String]
}

private enum ProbeError: Error {
    case unsupportedInput
    case missingDayBoundary
}

private enum Clock {
    case fixed(Int)
    case named(TimeZone)

    init(_ input: Input) throws {
        switch (input.offsetMinutes, input.namedZone) {
        case let (minutes?, nil) where (-1439...1439).contains(minutes):
            self = .fixed(minutes * 60)
        case let (nil, name?) where TimeZone.knownTimeZoneIdentifiers.contains(name):
            guard let zone = TimeZone(identifier: name) else { throw ProbeError.unsupportedInput }
            self = .named(zone)
        default:
            throw ProbeError.unsupportedInput
        }
    }

    // Use an unzoned civil axis represented by a UTC date, not elapsed time through DST.
    func civilMillis(_ utcMs: Int64) -> Int64 {
        let offset: Int
        switch self {
        case let .fixed(seconds): offset = seconds
        case let .named(zone): offset = zone.secondsFromGMT(for: instant(utcMs))
        }
        return utcMs + Int64(offset) * 1000
    }

    func dayBoundary(_ midnight: Int64, utc: Calendar) throws -> Int64 {
        switch self {
        case let .fixed(offset):
            return max(0, midnight - Int64(offset) * 1000)
        case let .named(zone):
            var local = utc
            local.timeZone = zone
            let anchor = instant(midnight - 2 * dayMs)
            for reading in [midnight, midnight + 3_600_000] {
                let fields = utc.dateComponents([.year, .month, .day, .hour, .minute, .second],
                                                from: instant(reading))
                if let match = local.nextDate(after: anchor, matching: fields, matchingPolicy: .strict,
                                              repeatedTimePolicy: .first, direction: .forward) {
                    let stamp = Int64((match.timeIntervalSince1970 * 1000).rounded())
                    if civilMillis(stamp) == reading { return max(0, stamp) }
                }
            }
            throw ProbeError.missingDayBoundary
        }
    }
}

private let dayMs: Int64 = 86_400_000

private func instant(_ utcMs: Int64) -> Date {
    Date(timeIntervalSince1970: Double(utcMs) / 1000)
}

private func window(_ input: Input) throws -> Window? {
    // The probe excludes pre-epoch now and the distant calendar/Date limits of production.
    guard (0..<4_102_444_800_000).contains(input.nowUTCms) else { throw ProbeError.unsupportedInput }
    let clock = try Clock(input)
    var utc = Calendar(identifier: .gregorian)
    utc.timeZone = TimeZone(secondsFromGMT: 0)!
    let format = DateFormatter()
    format.locale = Locale(identifier: "en_US_POSIX")
    format.calendar = utc
    format.timeZone = utc.timeZone
    format.dateFormat = "yyyy-MM-dd'T'HH:mm"
    let now = clock.civilMillis(input.nowUTCms)

    func bounds(_ low: Int64, _ high: Int64, _ civilLow: Int64, _ civilHigh: Int64) -> Window {
        Window(utcMs: [low, high], civilMinutes: [civilLow, civilHigh].map { format.string(from: instant($0)) })
    }

    if input.keep == "day" {
        let midnight = Int64(utc.startOfDay(for: instant(now)).timeIntervalSince1970) * 1000
        let next = midnight + dayMs
        let lower = try clock.dayBoundary(midnight, utc: utc)
        let upper = try clock.dayBoundary(next, utc: utc)
        return bounds(lower, max(0, upper - 1), midnight, next - 60_000)
    }
    let seconds: UInt32
    if input.keep == "default" {
        seconds = 5
    } else {
        let digits = input.keep.dropLast()
        guard input.keep.hasSuffix("s"), !digits.isEmpty,
              digits.utf8.allSatisfy({ (48...57).contains($0) }), let parsed = UInt32(digits)
        else { throw ProbeError.unsupportedInput }
        seconds = min(parsed, 86_400)
    }
    guard seconds != 0 else { return nil }
    let span = Int64(seconds) * 1000
    let slack = span + 60_000
    return bounds(max(0, input.nowUTCms - span), input.nowUTCms + span, now - slack, now + slack)
}

do {
    let input = try JSONDecoder().decode(Input.self, from: FileHandle.standardInput.readDataToEndOfFile())
    let output = try JSONEncoder().encode(window(input))
    FileHandle.standardOutput.write(output)
    FileHandle.standardOutput.write(Data([10]))
} catch {
    FileHandle.standardError.write(Data("R68 probe: \(error)\n".utf8))
    exit(2)
}
