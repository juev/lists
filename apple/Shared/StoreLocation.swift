import Foundation

/// The rule that decides where the database lives, shared by the app, its
/// share extension, the helper and the Swift probes under `docs/research`.
///
/// Foundation-only: a probe compiles this file next to `NativeStore.swift`, so
/// it takes the directory and the historical file name from the same code the
/// shipped targets use. It does not open the store and knows no app type.
enum StoreLocation {
    /// The database file name inside the storage directory. It has always been
    /// this name; backups and the Android probe depend on it.
    static let databaseName = "lists.sqlite"

    /// The user's Application Support directory: where a build without an App
    /// Group keeps the store. `directory` appends `Lists` to it.
    static var applicationSupport: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    }

    /// The branch rule itself, with its inputs passed in so that a probe can
    /// assert each branch. The closures keep the lookups lazy: the App Group is
    /// asked only when a DEBUG override is absent, and Application Support only
    /// when there is no App Group.
    ///
    /// - Parameters:
    ///   - debug: a throwaway directory, used verbatim, or nil.
    ///   - group: the App Group container, or nil.
    ///   - support: the base of the Application Support fallback.
    static func directory(
        debug: () -> URL?,
        group: () -> URL?,
        support: () -> URL
    ) -> URL {
        if let debug = debug() { return debug }
        return (group() ?? support()).appendingPathComponent("Lists", isDirectory: true)
    }
}
