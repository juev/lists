import Dispatch
import Foundation

/// A single-process driver for the shared `NativeStore.rename` mutator and the
/// shared `StoreLocation` path rule.
///
/// It is given a throwaway directory, not a database file. It picks the
/// historical `lists.sqlite` from that directory through the same
/// `StoreLocation.directory` rule the shipped targets use, and names the chosen
/// file in its `started` frame so the caller can assert both processes opened
/// one file. `--check-paths <directory>` asserts the rule's three branches and
/// exits.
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

    private static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data((message + "\n").utf8))
        exit(2)
    }

    private static func directory(_ path: String) -> URL {
        URL(fileURLWithPath: path, isDirectory: true)
    }

    /// The database inside an explicit throwaway directory: the DEBUG branch of
    /// the shared rule, used verbatim, with the historical file name.
    static func database(in root: URL) -> URL {
        StoreLocation.directory(
            debug: { root },
            group: { nil },
            support: { root }
        ).appendingPathComponent(StoreLocation.databaseName)
    }

    /// Each branch by controlled input: DEBUG wins and the other lookups stay
    /// unseen, a group is used when there is no DEBUG override, and Application
    /// Support is the fallback only when neither exists.
    static func checkPaths(_ root: URL) {
        let group = root.appendingPathComponent("group", isDirectory: true)
        let support = root.appendingPathComponent("support", isDirectory: true)
        var groupAsked = false
        var supportAsked = false

        let debugWins = StoreLocation.directory(
            debug: { root },
            group: { groupAsked = true; return group },
            support: { supportAsked = true; return support })
        guard debugWins == root, !groupAsked, !supportAsked else {
            fail("debug branch: got \(debugWins.path), group asked \(groupAsked), support asked \(supportAsked)")
        }

        groupAsked = false
        supportAsked = false
        let grouped = StoreLocation.directory(
            debug: { nil },
            group: { groupAsked = true; return group },
            support: { supportAsked = true; return support })
        guard grouped == group.appendingPathComponent("Lists", isDirectory: true),
              groupAsked, !supportAsked else {
            fail("group branch: got \(grouped.path), group asked \(groupAsked), support asked \(supportAsked)")
        }

        groupAsked = false
        supportAsked = false
        let fallback = StoreLocation.directory(
            debug: { nil },
            group: { groupAsked = true; return nil },
            support: { supportAsked = true; return support })
        guard fallback == support.appendingPathComponent("Lists", isDirectory: true),
              groupAsked, supportAsked else {
            fail("support branch: got \(fallback.path), group asked \(groupAsked), support asked \(supportAsked)")
        }

        emit("paths debug=\(debugWins.path) group=\(grouped.path) support=\(fallback.path)")
    }

    static func main() {
        let args = CommandLine.arguments
        if args.count == 3 && args[1] == "--check-paths" {
            checkPaths(directory(args[2]))
            return
        }
        guard args.count == 4 else {
            fail("usage: contention-writer <directory> <task id> <title>\n"
                + "       contention-writer --check-paths <directory>")
        }
        let databaseURL = database(in: directory(args[1]))
        emit("started \(DispatchTime.now().uptimeNanoseconds) \(databaseURL.path)")
        do {
            // A millisecond wall clock, the unit the mutator's logical clock uses.
            let now = UInt64(Date().timeIntervalSince1970 * 1000)
            try NativeStore(file: databaseURL.path).rename(id: args[2], title: args[3], now: now)
            emit("done \(DispatchTime.now().uptimeNanoseconds) 0")
        } catch {
            FileHandle.standardError.write(Data("\(error)\n".utf8))
            emit("done \(DispatchTime.now().uptimeNanoseconds) 1")
            exit(1)
        }
    }
}
