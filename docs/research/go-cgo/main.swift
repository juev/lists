import Darwin
import ListsGo

guard CommandLine.arguments.count == 4 else { exit(2) }
let args = CommandLine.arguments.dropFirst().map { strdup($0) }
guard args.allSatisfy({ $0 != nil }) else { exit(2) }
let status = ListsGoRename(args[0], args[1], args[2])
args.forEach { free($0) }
exit(status)
