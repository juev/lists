import Foundation

private enum ProbeError: Error {
    case row, tooLong, setup, comparison
}

private func run() throws {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    let rows = try JSONDecoder().decode([[String]].self, from: input)
    let utf8 = try rows.map { row -> [UInt8] in
        guard row.count == 2 else { throw ProbeError.row }
        guard Int32(exactly: row[1].utf8.count) != nil else { throw ProbeError.tooLong }
        return Array(row[1].utf8)
    }
    guard let collator = r165_probe_open() else { throw ProbeError.setup }
    defer { r165_probe_close(collator) }

    let order = try rows.indices.sorted { a, b in
        let sign = utf8[a].withUnsafeBufferPointer { lhs in
            utf8[b].withUnsafeBufferPointer { rhs in
                r165_probe_compare(collator, lhs.baseAddress, Int32(lhs.count),
                                   rhs.baseAddress, Int32(rhs.count))
            }
        }
        switch sign {
        case -1: return true
        case 0: return a < b
        case 1: return false
        default: throw ProbeError.comparison
        }
    }
    try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(order.map { rows[$0] }))
}

do {
    try run()
} catch {
    FileHandle.standardError.write(Data("Swift ICU4C probe error: \(error)\n".utf8))
    exit(2)
}
