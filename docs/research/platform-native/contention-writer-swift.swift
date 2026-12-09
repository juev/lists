import Dispatch
import Foundation

/// A single-process driver for the shared `NativeStore.rename` mutator.
///
/// `NativeStore.rename` is compiled here unchanged from `apple/Shared`; no app
/// code in this tree calls that mutator yet, so this helper is what exercises it
/// in `check-swift-contention.py`. It prints `started` just before the call and
/// `done <nanoseconds> <status>` after it. `started` precedes the mutator's
/// `sqlite3_open_v2`, so it orders launches only; it does not show that this
/// process reached the SQLite busy wait.
@main
struct ContentionWriter {
    private static func emit(_ line: String) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }

    static func main() {
        let args = CommandLine.arguments
        guard args.count == 4 else {
            FileHandle.standardError.write(Data("usage: contention-writer <database> <task id> <title>\n".utf8))
            exit(2)
        }
        emit("started \(DispatchTime.now().uptimeNanoseconds)")
        do {
            // A millisecond wall clock, the unit the mutator's logical clock uses.
            let now = UInt64(Date().timeIntervalSince1970 * 1000)
            try NativeStore(file: args[1]).rename(id: args[2], title: args[3], now: now)
            emit("done \(DispatchTime.now().uptimeNanoseconds) 0")
        } catch {
            FileHandle.standardError.write(Data("\(error)\n".utf8))
            emit("done \(DispatchTime.now().uptimeNanoseconds) 1")
            exit(1)
        }
    }
}
