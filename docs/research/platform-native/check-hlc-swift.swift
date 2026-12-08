import Foundation

@main
struct CheckLogicalClock {
    static func main() throws {
        let fixture = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
        var clock = LogicalClock(device: "aaaaaaaaaaaa")
        for line in fixture.split(separator: "\n") where !line.hasPrefix("#") {
            let fields = line.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
            switch fields[0] {
            case "tick":
                let actual = clock.tick(UInt64(fields[1])!)
                precondition(actual == fields[2], "\(line): got \(actual)")
            case "observe":
                clock.observe(fields[1])
            case "valid", "invalid":
                precondition(LogicalClock.valid(fields[1]) == (fields[0] == "valid"), String(line))
            default:
                preconditionFailure("Unknown clock fixture: \(line)")
            }
        }
        print("PASS: Swift clock matches the Rust fixture")
    }
}
