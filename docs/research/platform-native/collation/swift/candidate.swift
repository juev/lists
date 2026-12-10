import Foundation

let input = FileHandle.standardInput.readDataToEndOfFile()
let rows = try JSONDecoder().decode([[String]].self, from: input)
let root = Locale(identifier: "root")
let sorted = rows.enumerated().sorted { lhs, rhs in
    switch lhs.element[1].compare(rhs.element[1], options: .caseInsensitive, range: nil, locale: root) {
    case .orderedSame: return lhs.offset < rhs.offset
    case .orderedAscending: return true
    case .orderedDescending: return false
    }
}
try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(sorted.map { $0.element }))
