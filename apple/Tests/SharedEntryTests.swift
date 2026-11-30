import AppKit
import UniformTypeIdentifiers
import XCTest

/// R166: the content that Share puts in the new-task form.
final class SharedEntryTests: XCTestCase {
    private let file = URL(fileURLWithPath: "/tmp/report.pdf")
    private let image = URL(fileURLWithPath: "/tmp/photo.png")

    func testFilesAloneKeepTheAttachmentsAndLeaveTheNoteEmpty() {
        for files in [[file], [image], [file, image]] {
            let item = NSExtensionItem()
            item.attachments = files.map { NSItemProvider(item: $0 as NSURL, typeIdentifier: UTType.fileURL.identifier) }

            checkContent(of: [item]) { content in
                XCTAssertEqual(content.notes, "")
                XCTAssertEqual(Set(content.files), Set(files))
            }
        }
    }

    func testSharedCaptionGoesInTheNoteWithTheFileAttached() {
        let item = NSExtensionItem()
        item.attributedContentText = NSAttributedString(string: "Review the report\nCheck the totals")
        item.attachments = [NSItemProvider(item: file as NSURL, typeIdentifier: UTType.fileURL.identifier)]

        checkContent(of: [item]) { content in
            XCTAssertEqual(content.notes, "Review the report\nCheck the totals")
            XCTAssertEqual(content.files, [self.file])
        }
    }

    func testSharedTextGoesInTheNote() {
        let item = NSExtensionItem()
        item.attachments = [NSItemProvider(item: "Read this" as NSString, typeIdentifier: UTType.plainText.identifier)]

        checkContent(of: [item]) { content in
            XCTAssertEqual(content.notes, "Read this")
        }
    }

    func testSharedLinkGoesInTheNote() {
        let item = NSExtensionItem()
        let link = NSURL(string: "https://example.com")!
        item.attachments = [NSItemProvider(item: link, typeIdentifier: UTType.url.identifier)]

        checkContent(of: [item]) { content in
            XCTAssertEqual(content.notes, "https://example.com")
        }
    }

    func testTheNoteKeepsTextFromSeveralSharedItems() {
        let first = NSExtensionItem()
        first.attributedContentText = NSAttributedString(string: "First excerpt")
        let second = NSExtensionItem()
        second.attributedContentText = NSAttributedString(string: "Second excerpt")

        checkContent(of: [first, second]) { content in
            XCTAssertEqual(content.notes, "First excerpt\nSecond excerpt")
        }
    }

    private func checkContent(of items: [NSExtensionItem], _ check: @escaping (SharedContent) -> Void) {
        let collected = expectation(description: "Share content collected")
        ShareViewController.collect(items) { content in
            XCTAssertTrue(content.failures.isEmpty)
            check(content)
            collected.fulfill()
        }
        wait(for: [collected], timeout: 5)
    }
}
