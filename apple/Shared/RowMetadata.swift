import Foundation

/// R167: the compact dates a collapsed task row puts in its secondary metadata line.
enum RowMetadata {
    /// The effective start and, when present, the completion or closure day of the task.
    /// The completion is the stored moment of `done`, shown as its day; a task closed as
    /// "won't do" uses the distinct label "Closed". Missing fields leave no placeholder.
    static func dates(start: String?, done: String?, wont: Bool, today: String = Moment.today()) -> [String] {
        var fields: [String] = []
        if let start, !start.isEmpty {
            fields.append(L("Start: %@", Moment.label(start, today: today)))
        }
        if let done, !done.isEmpty {
            let day = Moment.label(Moment.day(done), today: today)
            fields.append(wont ? L("Closed: %@", day) : L("Completed: %@", day))
        }
        return fields
    }

    /// Whether a row has any of the dates of R167, so its height reserves a second line only then.
    static func hasDates(start: String?, done: String?) -> Bool {
        !(start ?? "").isEmpty || !(done ?? "").isEmpty
    }
}
