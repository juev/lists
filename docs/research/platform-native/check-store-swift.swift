import Foundation

@main
struct CheckSwiftStore {
    static func main() {
        let args = CommandLine.arguments
        do {
            try NativeStore(file: args[1]).rename(id: args[2], title: args[3], now: 1)
        } catch {
            FileHandle.standardError.write(Data("\(error)\n".utf8))
            exit(1)
        }
    }
}
