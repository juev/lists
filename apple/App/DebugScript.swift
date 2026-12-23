#if DEBUG
import AppKit
import Quartz
import SwiftUI
import UserNotifications

/// Drives the app from inside for checks that need key presses: macOS lets no
/// outside process send them without the Accessibility permission. Debug
/// builds only. `LISTS_DEBUG_SCRIPT` holds steps separated by `;`:
/// `type:text`, `key:return`, `key:n+cmd`, `sleep:0.5`, `click:x,y` (`click:x,y,2` for a double click), `quick`, `settings`,
/// `click:view-title`, `click:titlebar`, `click:sidebar-heading`, `click:sidebar-empty`, `click:task-empty`, `click:task:Title` and `click:card-title` use the current layout (R44),
/// `state` (prints who has the keyboard, whether that is the sidebar, the text being typed into and the size of its field), `copyfiles:path,path` and `copyimage`
/// (fill the pasteboard), `draft` (prints the files and the dates of the open new-task card),
/// `code:17` (presses the key with that key code, whatever the layout, in the date editor: the open popover, or the one `dateeditor` made;
/// for a popover the press carries the window the popover hangs on, as a press on the keyboard does: `scripts/postkey.swift` sends
/// such a press from outside and is the check of that),
/// `dateeditor:2026-10-05` (builds the editor of the date popover with that value, or with none, in a window that is never shown,
/// and prints each value it applies: a hidden app shows no popovers), `datefield:time` and `datefield:calendar` (give the keyboard to its time field or to its calendar),
/// `dateeditor` alone prints who has the keyboard in the date editor and the day selected in its calendar,
/// `files` (prints the attachments of the selected task: the name of the copy made for Quick Look, the type the system sees in it and the size of the thumbnail;
/// whether its content is on this device; then how many attachments wait to sync,
/// the file whose row has the keyboard and how many times a card asked Quick Look for a file),
/// `sync` (starts a sync the way the toolbar icon does), `attach:/path` (attaches the file to the selected task, in the background: a following `sleep` waits for it), `filepointer` (prints the size of the layer the pointer works on over the first file of the open card, the items of its right-click menu and the file a drag would carry; `filepointer:click` also clicks it), `savefile:/path` (saves the first attachment of the selected task there, the way "Save As…" does once a place is chosen), `saveall:/folder` (saves every attachment of the selected task there, the way "Save All…" does once a folder is chosen, and prints what was saved), `showfile:0` (shows the attachment with that number the way a click on its name does;
/// a hidden app shows no panel), `preview` (prints whether the Quick Look panel is open) and `preview:close` (closes it),
/// `inbox` (switches to the Inbox view), `open` (expands the selected task), `edit` (opens it with the caret in the title, the way Return does), `select:1` and `select:-1` (move the selection the way the arrow keys do),
/// `pick:title` (selects a row the way a click does), `drag:title>target` (drops what a drag of that row carries on a row of the sidebar, R123),
/// `movemenu` (prints the items of "Move to list" in the menu of the selected row, R129),
/// `rowitem:Move to list>Title` (chooses the item at that path of the menu a right click on the selected row builds, and prints its titles; `rowitem:Due>Today`, `rowitem:Priority>High`),
/// `addsub:title` (adds a subtask to the selected task the way its field does on Return), `subtasks` (prints the lines of the selected task, or of the task
/// the selected subtask belongs to: the title and the state of each, which of them is a subtask without a card, the one whose title is being edited,
/// and the lines a search shows under its rows), `renamesub:old=new` (renames the subtask in its line: starts the edit the way Return on the selected
/// subtask does, puts the text in and ends it the way Return in the field does; `renamesub:old` only starts the edit, and `renamesub:old=new=esc` ends it the way Esc does),
/// `submenu:title` (prints the items of the menu of that subtask, the ones a right click on it builds its menu from; `submenu:title=Item` also chooses the item),
/// `find:text` (searches the way typing in the search field does, `find:` ends the search),
/// `newtask` (opens the card of a new task), `title:text` (fills its title), `finish` (closes it the way Return does: a card with a title becomes a task),
/// `draftsub:title` (adds a subtask to the new-task card the way its icon of subtasks, typing and Return in the field do, R113), `draftsubfield:text` (leaves the text in
/// that field without adding it), `draftsubedit:0=title` (corrects the typed line with that number) and `draftsubdrop:0` (removes it the way its button does); `draft` also prints the typed subtasks and the field,
/// `due:2026-10-05` and `repeat:2` (give the new-task card a due date and the preset with that index, the way its popovers do),
/// `due` alone (takes the due date away the way ⌫ in its popover does), `priority:3` (chooses the priority with that index in the card, 0 for none),
/// `mklist:Name` (creates a list whose defaults for new tasks are the high priority and "due today"), `draftlist:Name` (chooses that list or project in the card, `draftlist:inbox` the Inbox), `start:2026-10-05` (gives the card a start date), `drafttag:name` (adds a tag to the card, `drafttag` alone takes them all away),
/// `import:/path/to/file` (imports the file the way Import… does once it is chosen in the panel; `alert` then prints the report),
/// `alert` (prints the message the main window shows and the title of the open card of a new task, and dismisses the message); `draft` also prints the due date, the priority, the tags and the list the card shows,
/// `task` (prints the due date, the priority, the tags and the repeat of the selected task), `done` (completes it), `project` (makes it a project, or a task again, the way its menu does),
/// `projects` (prints the projects of the sidebar with their "done/total"), `completeproject:Title` (completes that project the way its mark in the sidebar does, R126),
/// `newproject:Title` (creates a project the way Create in the sheet of a new project does, R127),
/// `cards` (prints the open cards and the selected row), `rows` (prints the rows in the order they are drawn), `panel` (prints whether quick entry is on screen and what runs modally),
/// `windows` (prints the windows of the app),
/// `notes` (prints the note of the open card as it is drawn: what is hidden, what is replaced and which fonts differ),
/// `shot:/path/to.png` (draws that note into a file, on screen or not),
/// `settingstab:sync` (chooses the tab of the settings window: `general`, `tasks`, `notifications`, `sync`, `backups`), `settingsshot:/path/to.png` (draws the settings into a file from a window that is never shown),
/// `winshot:/path/to.png` (draws the main window into a file, on screen or not; a hidden window draws no rows, those of the sidebar among them),
/// `viewicons:/path/to.png` (draws the icons of the built-in views into a file in the light and the dark look and prints the symbol of each),
/// `rowshot:/path/to.png` (draws the row of the selected task into a file, eight pixels to a point: a hidden window draws no rows;
/// the launch arguments `-textScale 1.5 -fontDesign serif` choose the text for one run and save nothing),
/// `caret:5` (puts the cursor of that note at the offset), `box:0` (clicks the checkbox with that number in it),
/// `noteclick:5` (clicks the character of that note at the offset and prints the address a link there hands to the system; the browser is not opened),
/// `chips` (prints which chip of the card has the keyboard and which of its popovers is open; `key:backtab+shift` is ⇧Tab),
/// `ghost` (puts the windows of a hidden app on screen transparent, deaf to the mouse and without the keyboard, popovers that open later among them:
/// a hidden app shows no popovers; key presses then go to the open popover first, as they do when it has the keyboard),
/// `wont` (closes the selected task as "won't do"; `task` prints the state of the selected task), `go:completed`, `go:wontdo`, `go:today`, `go:all`, `go:trash`, `go:#tag`, `go:List name` and `go:Project title` (switch to those views),
/// `hideinbox:List name=move` (hides Inbox the way the dialog of R121 does, `=keep` without moving, `hideinbox:show` shows it; alone it prints the setting and the default list),
/// `completedview:on` and `completedview:off` (show the Completed and Won't do views always or never), `sidebarshow:wontDo=filled` (sets when a built-in view has a row in the sidebar: `always`, `filled` or `never`; `sidebarshow` alone prints the built-in rows there are), `fold:lists` (collapses that section of the sidebar or expands it, R161), `sidebarshot:/path/to.png` (draws the rows of the sidebar into a file from a window that is never shown), `scope` (prints the current view), `quit` (quits the app the way ⌘Q does), `search` (prints whether search is open as a field and its text),
/// `sidebarcolors` checks that the sidebar restores icon colours after emphasized selection (R79).
/// `calendarevents` (prints the setting of R78, the access the system gave, and how many calendars are listed and hidden; nothing is asked of the system),
/// `events:14:30=Bank,-=Birthday,09:00=Standup,y=Trip` (puts those events through the order of the block in place of the calendars of the system:
/// `-` is an all-day event, `y` one that began yesterday) and `events` alone print whether the block is on show and its lines,
/// `keepdone:5` (sets for how many seconds a completed task stays in view), `keepdone:day` (until the end of the day) and `keepdone` alone (prints it),
/// `sound:Glass` (chooses the sound of notifications without playing it, `sound:` the standard one; `sound` alone leaves the choice as it is) prints the choice,
/// whether a notification gets the standard sound, where the copy for the notification centre is and the sounds on offer; no notification is scheduled,
/// `leads` (prints what each stored choice of "task due at a time" means, R36, and the choice of this Mac),
/// `origins` (prints what each row of the view says about the list and the project of its task and the colour of the list, R72),
/// `notifications` (prints whether the system allows notifications for the app, the requests it holds and whether Settings show the line about a refusal, R111; nothing is asked and nothing is scheduled;
/// with `LISTS_DEBUG_DIR` it also prints the plan of the run, which is not handed to the system: the requests the system holds are those of the installed copy;
/// `notifications:ask` also repeats the request for the permission and prints the answer, unless the app was never asked: that would open the dialog;
/// `notifications:denied` and `notifications:allowed` give the model that answer without asking the system and print whether Settings show the line),
/// `dock` (prints the settings of R116, the activation policy of the app, whether its item is in the menu bar and whether a start at login would be hidden;
/// `dock:item=off`, `dock:hidden=on` and `dock:window=off` choose first, the way Settings do; with `LISTS_DEBUG_AT_LOGIN` set the app takes its start for one made by the system at login),
/// `appearance:dark`, `appearance:light` and `appearance:system` (choose the look the way Settings does),
/// `appearance` alone prints the choice and the look each window of the app has, the quick-entry panel among them,
/// `dockcount:today`, `dockcount:overdue` and `dockcount:none` (choose what the Dock icon counts the way Settings does, R103),
/// `dockcount` alone prints the choice, the label the Dock tile carries and the counts it is taken from,
/// `menu:Title` (prints whether the menu bar item with that title is enabled),
/// `rowmenu:300,140` (prints the items of the menu a right click at that point of the window would open, without opening it;
/// `rowmenu:300,140=Title` also chooses the item with that title; asking the list for the menu of a row leaves its highlight over the row,
/// and a later `rowmenu` in the same run finds the highlight under the pointer in place of the row, so a subtask is asked first), `undo` (prints what ⌘Z would take back and takes it back),
/// `sidebar` (prints how many rows each list of the main window has, the sidebar among them),
/// `rowheights` (prints the height of each row of the task list in points and the spacing chosen, R122; `spacing:compact`, `spacing:normal` and `spacing:relaxed` choose it the way Settings do),
/// `copytext:text`, `copysecret:text` and `copyfile:path` (fill the pasteboard quick entry reads; with `LISTS_DEBUG_PASTEBOARD=name` that is a pasteboard of its own, not the general one),
/// `clipnotes:on` and `clipnotes:off` (flip the setting of R58), `quicknote` (shows quick entry transparent and without the keyboard, and prints the note it starts with; `quicknote:/path.png` also draws the card into a file),
/// `veil` (makes the windows of the app transparent and deaf to the mouse and leaves the app hidden) and
/// `hideapp` (hides the app the way Hide Lists does), `unhideapp` (shows it again without making it active),
/// `quickopen` and `quickclose` (show quick entry transparent and without the keyboard, and close it; while it is open that way, `type` and `key` go to its card),
/// `menubarlists` (does to the app what Open Lists in the menu bar window does), `menubaropen` and `menubarclose` (click the menu bar item, the windows that come on screen
/// made transparent, and print the windows on screen; the menu bar window takes the keyboard, so these are not for a run beside a person at work),
/// `apphidden` (prints whether the app is hidden, whether it is active, how many of its main windows are ordered in and how many of its windows the window server has on screen),
/// `closemain` (closes the main window), `showlists` (does what the key that shows Lists does, R124; with `LISTS_DEBUG_QUIET` it leaves
/// the app in the background), `mainwindow` (prints whether the main window is there, on screen, minimised and key, and the answer of R124
/// for each state of the app),
/// `quicktrace` (shows quick entry transparent and without the keyboard, and prints its geometry frame by frame:
/// a line that differs from the next one is a card that moved after it was shown).
/// `undostate` (prints whether a group of changes is open in the undo manager; `undo` after several scripted presses takes all of them back at once,
/// which a person at the keyboard does not get: `scripts/postkey.swift` sends presses each of which is undone on its own, #230).
/// With `LISTS_DEBUG_DIR=/folder` the run has its data in that folder, and its settings as well, in `settings.plist`: it starts with the defaults
/// and leaves the settings and the notifications of the installed copy alone. The key of quick entry is still the one of the installed copy.
/// A setting the installed copy holds is read in place of the one the check wrote (seen with `lastUsedList`, #255): what was written is
/// in `settings.plist`, read it with `defaults read`.
/// `keychain:…` (the secrets of sync in the keychain, #241: `former=account=secret`, `save=account=secret`, `load=account`, `delete=account`, `forget`, `wipe=account,account`;
/// prints the answer and how many items of the keychain were opened since `forget`; with `LISTS_DEBUG_DIR` the items are those of the check, not of the installed copy).
/// With `LISTS_DEBUG_LAUNCH_PROBE` set the launch carries a probe that stops the app when the event loop is run while the model is built,
/// and prints a line when it is not; `scripts/check-launch.sh` is the check that uses it.
/// With `LISTS_DEBUG_HOLD_START=10` the launch is held for that many seconds right after the helper is restarted (R115): the stand-in for a launch
/// that waits for an answer about the keychain.
/// With `LISTS_DEBUG_QUIET` set the script leaves the app in the background instead of bringing its window forward;
/// key presses then go straight to the main window, which takes them hidden as well, and so do clicks after `ghost`.
@MainActor
enum DebugScript {
    /// The chip of the card that has the keyboard and the popover it has open, as the cards report them.
    static var chip: String?
    static var popover: String?
    /// The attachment whose row has the keyboard, as its card reports it.
    static var file: String?
    /// How many times a card asked Quick Look for a file; a hidden app shows no panel.
    static var shows = 0
    /// Asks the card of the selected task to show the attachment with the number in `object`.
    static let showFile = Notification.Name("org.evsyukov.lists.debug.showFile")

    private static let codes: [String: (UInt16, String)] = [
        "return": (36, "\r"), "esc": (53, "\u{1b}"), "space": (49, " "), "down": (125, "\u{F701}"), "up": (126, "\u{F700}"),
        "tab": (48, "\t"), "backtab": (48, "\u{19}"), "delete": (51, "\u{7f}"),
    ]

    static func runIfAsked() {
        guard let script = ProcessInfo.processInfo.environment["LISTS_DEBUG_SCRIPT"] else { return }
        setlinebuf(stdout)
        let steps = script.split(separator: ";").map { String($0).trimmingCharacters(in: .whitespaces) }
        _Concurrency.Task { @MainActor in
            try? await _Concurrency.Task.sleep(for: .seconds(1.5))
            let quiet = ProcessInfo.processInfo.environment["LISTS_DEBUG_QUIET"] != nil
            for _ in 0..<30 where !quiet && NSApp.keyWindow == nil {
                NSApp.activate(ignoringOtherApps: true)
                NSApp.windows.first { $0.canBecomeMain }?.makeKeyAndOrderFront(nil)
                try? await _Concurrency.Task.sleep(for: .milliseconds(150))
            }
            for step in steps {
                let name = step.split(separator: ":", maxSplits: 1).first.map(String.init) ?? step
                let argument = step.contains(":") ? String(step.dropFirst(name.count + 1)) : ""
                switch name {
                case "sleep": try? await _Concurrency.Task.sleep(for: .seconds(Double(argument) ?? 0.5))
                case "type": for character in argument { press(String(character), code: 0, flags: []) }
                case "key":
                    let parts = argument.split(separator: "+").map(String.init)
                    var flags: NSEvent.ModifierFlags = []
                    if parts.contains("cmd") { flags.insert(.command) }
                    if parts.contains("opt") { flags.insert(.option) }
                    if parts.contains("shift") { flags.insert(.shift) }
                    let key = codes[parts[0]] ?? (0, parts[0])
                    press(key.1, code: key.0, flags: flags)
                case "click":
                    // Points from the top left corner of the window the script types into.
                    // `click:x,y,2` is a double click: a press and a release, and the same again as the second of a pair.
                    let xy = argument.split(separator: ",").compactMap { Double($0) }
                    if let window = target,
                       let point = xy.count >= 2 ? NSPoint(x: xy[0], y: Double(window.frame.height) - xy[1]) : clickPoint(argument, in: window) {
                        for count in 1...max(1, xy.count > 2 ? Int(xy[2]) : 1) {
                            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                                if let event = NSEvent.mouseEvent(
                                    with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                    windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: count, pressure: 1) {
                                    // Queued, not sent: a view that tracks the mouse waits for the release in the queue.
                                    NSApp.postEvent(event, atStart: false)
                                }
                            }
                        }
                    } else {
                        print("debug: no click target \(argument)")
                    }
                case "copyfiles":
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.writeObjects(argument.split(separator: ",").map { NSURL(fileURLWithPath: String($0)) })
                case "copyimage":
                    let image = NSImage(size: NSSize(width: 8, height: 8), flipped: false) { rect in
                        NSColor.red.setFill()
                        rect.fill()
                        return true
                    }
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setData(image.tiffRepresentation, forType: .tiff)
                case "draft":
                    let draft = AppModel.shared.draft
                    print("debug: draft files \(draft?.files.map(\.lastPathComponent) ?? []), start \(draft?.start ?? "none"), due \(draft?.due ?? "none")")
                    if let draft {
                        let model = AppModel.shared
                        print("debug: draft shows start \(model.shownStart(draft) ?? "none"), due \(model.shownDue(draft) ?? "none"), priority \(model.shownPriority(draft).title), tags \(draft.tags), list \(model.list(draft.listId).map(model.listName) ?? "none"), project \(draft.parentId.flatMap { id in model.projects.first { $0.id == id }?.title } ?? "none")")
                        print("debug: draft subtasks \(draft.subtasks), field \"\(draft.subtaskText)\", \(draft.subtasksShown ? "shown" : "not shown"), saves \(draft.typedSubtasks)")
                    }
                case "code":
                    // A press on the keyboard comes with the window a popover hangs on, not with the popover.
                    if let code = UInt16(argument) {
                        // The date popover takes its keys before the calendar does, as key equivalents of its window.
                        let window = popoverWindow ?? dateEditor
                        let event = NSEvent.keyEvent(
                            with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                            windowNumber: window?.windowNumber ?? 0, context: nil, characters: "", charactersIgnoringModifiers: "",
                            isARepeat: false, keyCode: code)
                        let taken = event.map { window?.performKeyEquivalent(with: $0) ?? false } ?? false
                        print("debug: code \(code) \(window == nil ? "no date editor" : taken ? "taken" : "not taken")")
                    }
                case "dateeditor":
                    if step.contains(":") {
                        dateEditor = editorWindow(value: argument.isEmpty ? nil : argument)
                    } else {
                        let window = popoverWindow ?? dateEditor
                        let pickers = datePickers(in: window?.contentView)
                        let day = pickers.first { $0.datePickerStyle == .clockAndCalendar }.map { Moment.string($0.dateValue, withTime: false) }
                        print("debug: date editor \(window == nil ? "closed" : "open"), first responder \(window?.firstResponder.map { String(describing: type(of: $0)) } ?? "none"), selected \(day ?? "none")")
                    }
                case "datefield":
                    let window = popoverWindow ?? dateEditor
                    let field = datePickers(in: window?.contentView).first { ($0.datePickerStyle == .clockAndCalendar) == (argument == "calendar") }
                    print("debug: \(argument) field \(field.map { window?.makeFirstResponder($0) ?? false }.map { $0 ? "has the keyboard" : "refused the keyboard" } ?? "missing")")
                case "files":
                    let files = AppModel.shared.selection.flatMap { try? AppModel.shared.store?.attachments(taskId: $0) } ?? []
                    for file in files {
                        let named = AttachmentFiles.named(file)
                        let thumbnail = file.localPath.flatMap { AttachmentFiles.thumbnail(path: $0, pixels: 56) }
                        let type = named.flatMap { try? $0.resourceValues(forKeys: [.contentTypeKey]).contentType?.identifier } ?? "-"
                        print("debug: file \(file.name) named=\(named?.lastPathComponent ?? "-") type=\(type) thumbnail=\(thumbnail.map { "\($0.width)x\($0.height)" } ?? "-") content=\(file.localPath == nil ? "waiting" : "here")")
                    }
                    print("debug: attachments waiting to sync \(AppModel.shared.syncStatus.attachmentsWaiting)")
                    print("debug: file row with the keyboard \(file ?? "none"), asked to show \(shows) times")
                case "attach":
                    if let id = AppModel.shared.selection { AppModel.shared.attach([URL(fileURLWithPath: argument)], to: id) }
                case "filepointer":
                    // The layer over a file of the open card: what its right click offers and what a drag would carry.
                    func find(_ view: NSView?) -> FilePointerView? {
                        guard let view else { return nil }
                        if let found = view as? FilePointerView { return found }
                        for sub in view.subviews { if let found = find(sub) { return found } }
                        return nil
                    }
                    if let pointer = find(target?.contentView) {
                        print("debug: file pointer \(Int(pointer.frame.width))x\(Int(pointer.frame.height)), menu \(pointer.fileMenu().items.map(\.title)), drags \(pointer.url()?.lastPathComponent ?? "nothing")")
                        if argument == "click" { pointer.clicked() }
                    } else {
                        print("debug: file pointer none")
                    }
                case "savefile":
                    // Saves the first attachment of the selected task the way "Save As…" does once a place is chosen.
                    if let task = AppModel.shared.selectedTask, let file = (try? AppModel.shared.store?.attachments(taskId: task.id))?.first {
                        let result = Result { try AttachmentFiles.save(file, to: URL(fileURLWithPath: argument)) }
                        print("debug: saved \(file.name) to \(argument): \(result)")
                    }
                case "saveall":
                    // Saves every attachment of the selected task the way "Save All…" does once a folder is chosen.
                    if let id = AppModel.shared.selection { AppModel.shared.saveAttachments(of: id, into: URL(fileURLWithPath: argument)) }
                case "showfile": NotificationCenter.default.post(name: showFile, object: Int(argument) ?? 0)
                case "sync": AppModel.shared.syncNow()
                case "preview":
                    if step.contains(":") {
                        if QLPreviewPanel.sharedPreviewPanelExists() { QLPreviewPanel.shared().close() }
                    } else {
                        let panel = QLPreviewPanel.sharedPreviewPanelExists() ? QLPreviewPanel.shared() : nil
                        print("debug: preview \(panel?.isVisible == true ? "open" : "closed"), app \(NSApp.isHidden ? "hidden" : "shown") \(NSApp.isActive ? "active" : "inactive")")
                    }
                case "open":
                    if let id = AppModel.shared.selection { AppModel.shared.toggleExpanded(id) }
                case "edit":
                    if let id = AppModel.shared.selection { AppModel.shared.edit(id) }
                case "select": AppModel.shared.moveSelection(Int(argument) ?? 1)
                case "pick": AppModel.shared.selection = taskId(titled: argument)
                // R117: `pickmore:title` is a click with ⌘, `pickto:title` one with Shift, `extend:1` Shift with an arrow,
                // `selectall` is ⌘A, `unpick` Esc; `picked` prints the selected rows in the order of the view.
                case "pickmore": taskId(titled: argument).map { AppModel.shared.click($0, command: true) }
                case "pickto": taskId(titled: argument).map { AppModel.shared.click($0, shift: true) }
                case "extend": AppModel.shared.extendSelection(Int(argument) ?? 1)
                case "selectall": AppModel.shared.selectAll()
                case "unpick": print("debug: unpick \(AppModel.shared.clearPicked())")
                case "picked":
                    let model = AppModel.shared
                    print("debug: picked \(model.selectedTasks.map(\.title)), several \(!model.picked.isEmpty), lead \(model.selectedTask?.title ?? "none")")
                case "batch":
                    // R117: `batch:complete`, `wont`, `delete`, `restore`, `due=2026-10-20`, `start=…`, `priority=high`, `move=List name`, `tag=name`;
                    // R129: `project=Project title`.
                    let model = AppModel.shared
                    let parts = argument.split(separator: "=", maxSplits: 1).map(String.init)
                    let value = parts.count > 1 ? parts[1] : ""
                    let action: BatchAction? = switch parts.first ?? "" {
                    case "complete": .complete
                    case "wont": .wontDo
                    case "delete": .delete
                    case "restore": .restore
                    case "due": .due(value)
                    case "start": .start(value)
                    case "priority": .priority(value == "high" ? .high : value == "medium" ? .medium : value == "low" ? .low : .none)
                    case "move": (value == "inbox" ? "inbox" : model.lists.first { $0.name == value }?.id).map { .move(listId: $0) }
                    case "tag": .tag(AppModel.cleanTag(value))
                    case "project": model.projects.first { $0.title == value }.map { .project(id: $0.id) }
                    default: nil
                    }
                    print("debug: batch \(argument) changed \(action.map { model.batch($0) } ?? -1)")
                case "drag":
                    // R123: `drag:title>target` drops what a drag of that row carries on a row of the sidebar the way the drop
                    // does there: `inbox`, `today`, `upcoming`, a list name or a project title; prints the titles carried and whether the drop was taken.
                    let model = AppModel.shared
                    let parts = argument.split(separator: ">", maxSplits: 1).map(String.init)
                    let target = parts.count > 1 ? parts[1] : ""
                    let scope: Scope? = switch target {
                    case "inbox": .inbox
                    case "today": .today
                    case "upcoming": .upcoming
                    default: model.lists.first { $0.name == target }.map { .list(id: $0.id) }
                        ?? model.projects.first { $0.title == target }.map { .project(id: $0.id) }
                    }
                    let ids = taskId(titled: parts[0]).map(model.dragIds) ?? []
                    print("debug: drag \(ids.compactMap(model.row).map(\.title)) taken \(scope.map { model.drop(ids, on: $0) } ?? false)")
                case "dragwrite", "reorder":
                    // #308: `dragwrite:title` prints what the task table puts on the pasteboard for a drag of that row, with the
                    // size of the picture at the pointer; `reorder:title>before` drops that row between rows, before the row of
                    // the task `before` (`end` for the end of the list), the way the table does.
                    let table = tables(in: target?.contentView?.superview).compactMap { $0 as? TaskTableView }.first
                    let parts = argument.split(separator: ">", maxSplits: 1).map(String.init)
                    guard let table, let coordinator = table.coordinator, let id = taskId(titled: parts[0]),
                          let row = coordinator.rows.firstIndex(where: { $0.taskId == id }) else {
                        print("debug: \(name) no task table or no row \(parts.first ?? "")")
                        break
                    }
                    if name == "dragwrite" {
                        let item = coordinator.tableView(table, pasteboardWriterForRow: row) as? NSPasteboardItem
                        let ids = item?.string(forType: .string)?.split(separator: "\n").map(String.init) ?? []
                        let image = TaskTable.Coordinator.dragImage(title: taskTitle(id), count: ids.count)
                        print("debug: drag writes \(ids.map(taskTitle)), picture \(Int(image.size.width))x\(Int(image.size.height))")
                    } else {
                        let before = parts.count > 1 && parts[1] != "end" ? taskId(titled: parts[1]).flatMap { b in coordinator.rows.firstIndex { $0.taskId == b } } : coordinator.rows.count
                        print("debug: reorder \(before.map { coordinator.move(AppModel.shared.dragIds(id), toRow: $0) } ?? false), can reorder \(AppModel.shared.canReorder)")
                    }
                case "batchmenu":
                    // The menu a right click on the selected row builds while several rows are selected.
                    let model = AppModel.shared
                    let items = model.selectedTask.flatMap { TaskMenus.batchItems(for: $0, model) }
                    print("debug: batch menu \(items.map { $0.filter { !$0.isDivider }.map { item in item.children.map { "\(item.title) ▸ \($0.count)" } ?? item.title } }.map(String.init(describing:)) ?? "none")")
                case "movemenu":
                    // R129: the items of "Move to list" in the menu a right click on the selected row builds, the one of several
                    // selected rows or of the row alone: a header in brackets, an item that is not available with a minus.
                    let model = AppModel.shared
                    let items = model.selectedTask.map { TaskMenus.taskItems(for: $0, model) } ?? []
                    let move = items.first { $0.title == L("Move to list") }?.children ?? []
                    print("debug: move menu \(move.filter { !$0.isDivider }.map { $0.isHeader ? "[\($0.title)]" : $0.disabled ? "-" + $0.title : $0.title })")
                case "rowitem":
                    // The item of the menu of the selected row, chosen the way a click on it does.
                    let model = AppModel.shared
                    var items = model.selectedTask.map { TaskMenus.taskItems(for: $0, model) } ?? []
                    var item: RowMenuItem?
                    for title in argument.split(separator: ">").map(String.init) {
                        item = items.first { !$0.isDivider && !$0.isHeader && ($0.title == title || $0.title == L(title)) }
                        items = item?.children ?? []
                    }
                    if let item, item.children == nil, !item.disabled {
                        item.action()
                        print("debug: row item \(argument) chosen")
                    } else {
                        print("debug: row item \(argument) not found or not available")
                    }
                case "addsub":
                    let model = AppModel.shared
                    if let id = model.selection {
                        model.showSubtasks(id)
                        model.add(argument, parent: id)
                    }
                case "subtasks":
                    let model = AppModel.shared
                    let selected = model.selectedTask
                    let parent = selected.flatMap { model.isSubtask($0) ? $0.parentId : $0.id }
                    let lines = (parent.flatMap { model.children[$0] } ?? []).map { line in
                        "\(line.title) [\(line.wont ? "wont do" : line.done != nil ? "completed" : "open")\(model.isSubtask(line) ? ", line" : ", task")]"
                    }
                    let found = model.found.map { "\(taskTitle($0.key)): \($0.value.map(\.title))" }.sorted()
                    print("debug: subtasks of \(parent.map(taskTitle) ?? "none") \(lines), renaming \(model.renaming.map(taskTitle) ?? "none"), found \(found)")
                case "renamesub":
                    let parts = argument.split(separator: "=", omittingEmptySubsequences: false).map(String.init)
                    let model = AppModel.shared
                    if let task = shown.first(where: { $0.title == parts[0] }) {
                        // The same calls as Return on the selected subtask, typing, and Return or Esc in its field.
                        model.toggleEditing(task.id)
                        if parts.count > 1 {
                            model.renamingTitle = parts[1]
                            model.finishRenaming(task.id, save: parts.count < 3)
                        }
                    } else {
                        print("debug: no subtask \(parts[0])")
                    }
                case "submenu":
                    let parts = argument.split(separator: "=", maxSplits: 1).map(String.init)
                    if let task = shown.first(where: { $0.title == parts.first }), AppModel.shared.isSubtask(task) {
                        let items = TaskMenus.subtaskItems(task, AppModel.shared)
                        print("debug: subtask menu \(items.map(\.title))")
                        if parts.count == 2 { items.first { $0.title == parts[1] }?.action() }
                    } else {
                        print("debug: no subtask \(parts.first ?? "")")
                    }
                case "find": AppModel.shared.search = argument
                case "newtask": AppModel.shared.startDraft()
                case "title": AppModel.shared.draft?.title = argument
                case "finish": AppModel.shared.finishDraft()
                case "draftsub", "draftsubfield":
                    // The same calls as a click on the icon of subtasks, typing, and Return in the field (R113).
                    AppModel.shared.draft?.subtasksShown = true
                    AppModel.shared.draft?.subtaskText = argument
                    if name == "draftsub" { AppModel.shared.draft?.addSubtask() }
                case "draftsubedit":
                    let parts = argument.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
                    if let index = Int(parts[0]), AppModel.shared.draft?.subtasks.indices.contains(index) == true {
                        AppModel.shared.draft?.subtasks[index] = parts.count > 1 ? parts[1] : ""
                    }
                case "draftsubdrop":
                    if let index = Int(argument), AppModel.shared.draft?.subtasks.indices.contains(index) == true {
                        AppModel.shared.draft?.subtasks.remove(at: index)
                    }
                case "due":
                    AppModel.shared.draft?.due = argument.isEmpty ? nil : argument
                    AppModel.shared.draft?.dueRemoved = argument.isEmpty
                case "priority":
                    if let index = Int(argument), Priority.all.indices.contains(index) {
                        AppModel.shared.draft?.priority = Priority.all[index]
                        AppModel.shared.draft?.priorityChosen = true
                    }
                case "mklist":
                    AppModel.shared.perform { store in
                        let id = try store.createList(name: argument).id
                        try store.setListDefaults(id: id, priority: .high, dueToday: true)
                    }
                case "draftlist":
                    if let list = AppModel.shared.lists.first(where: { $0.name == argument || $0.id == argument }) {
                        AppModel.shared.draft?.listId = list.id
                        AppModel.shared.draft?.parentId = nil
                    } else if let project = AppModel.shared.projects.first(where: { $0.title == argument }) {
                        // R129: a project chosen in the card, the way its choice in the menu of the list does.
                        AppModel.shared.draft?.listId = project.listId
                        AppModel.shared.draft?.parentId = project.id
                    }
                case "drafttag":
                    if argument.isEmpty { AppModel.shared.draft?.tags = [] } else { AppModel.shared.draft?.tags.append(argument) }
                case "import": AppModel.shared.importFile(at: URL(fileURLWithPath: argument))
                case "alert":
                    print("debug: alert \(AppModel.shared.alert ?? "none"), draft \(AppModel.shared.draft.map { "\"\($0.title)\"" } ?? "none")")
                    AppModel.shared.alert = nil
                case "start":
                    AppModel.shared.draft?.start = argument.isEmpty ? nil : argument
                    AppModel.shared.draft?.startRemoved = argument.isEmpty
                case "repeat":
                    if let index = Int(argument), Repeat.presets.indices.contains(index) { AppModel.shared.draft?.repeat = Repeat.presets[index].1 }
                case "project":
                    // What "Make project" of the menu of the selected task does.
                    if let task = AppModel.shared.selectedTask { AppModel.shared.perform { try $0.setProject(id: task.id, project: !task.isProject) } }
                case "done": AppModel.shared.selectedTask.map(AppModel.shared.toggleDone)
                case "projects": print("debug: projects \(AppModel.shared.projects.map { "\($0.title) \($0.subtasksDone)/\($0.subtasksTotal)" })")
                case "completeproject": AppModel.shared.projects.first { $0.title == argument }.map(AppModel.shared.completeProject)
                case "newproject": AppModel.shared.createProject(title: argument)
                case "wont": AppModel.shared.selectedTask.map(AppModel.shared.wontDo)
                case "task":
                    let task = AppModel.shared.selectedTask
                    print("debug: task \(task?.title ?? "none"), start \(task?.start ?? "none"), due \(task?.due ?? "none"), effective due \(task?.effectiveDue ?? "none"), priority \(task?.priority.title ?? "none"), tags \(task?.tags ?? []), repeat \(task?.repeat?.summary ?? "none"), state \(task.map { $0.wont ? "wont do" : $0.done != nil ? "completed" : "open" } ?? "none")")
                case "inbox": AppModel.shared.scope = .inbox
                case "go":
                    let model = AppModel.shared
                    switch argument {
                    case "wontdo": model.scope = .wontDo
                    case "completed": model.scope = .completed
                    case "today": model.scope = .today
                    case "all": model.scope = .all
                    case "trash": model.scope = .trash
                    case _ where argument.hasPrefix("#"): model.scope = .tag(name: String(argument.dropFirst()))
                    default:
                        model.scope = model.lists.first { $0.name == argument }.map { .list(id: $0.id) }
                            ?? model.projects.first { $0.title == argument }.map { .project(id: $0.id) } ?? .inbox
                    }
                case "completedview":
                    for scope in [Scope.completed, .wontDo] { AppModel.shared.setSidebarShow(scope, argument != "off" ? .always : .never) }
                case "sidebarshow":
                    // `sidebarshow:wontDo=filled` sets when a built-in view has a row; alone it prints the rows there are.
                    let parts = argument.split(separator: "=").map(String.init)
                    if parts.count == 2, let scope = Scope.builtins.first(where: { $0.builtinName == parts[0] }), let show = SidebarShow(rawValue: parts[1]) {
                        AppModel.shared.setSidebarShow(scope, show)
                    } else {
                        print("debug: sidebar shows \(AppModel.shared.shownBuiltins.compactMap(\.builtinName))")
                    }
                case "fold":
                    // R161: `fold:lists` collapses that section of the sidebar or expands it, as a click on its heading does.
                    if let section = SidebarSection(rawValue: argument) { AppModel.shared.foldedSections.formSymmetricDifference([section]) }
                case "hideinbox":
                    // `hideinbox:List name=move` hides Inbox the way the dialog of R121 does (`=keep` without moving);
                    // `hideinbox:show` shows it again; alone it prints the setting, the default lists and the Inbox counter.
                    let model = AppModel.shared
                    let parts = argument.split(separator: "=").map(String.init)
                    if argument == "show" { model.showInbox() }
                    else if parts.count == 2, let list = model.listsForHiddenInbox.first(where: { $0.name == parts[0] }) {
                        model.hideInbox(movingTo: list.id, moveTasks: parts[1] == "move")
                    }
                    let name = { (id: String) in model.lists.first { $0.id == id }.map { $0.id == "inbox" ? "Inbox" : $0.name } ?? id }
                    print("debug: inbox \(model.inboxHidden ? "hidden" : "shown"), open \(model.counts.inbox), new tasks \(model.newTaskList == "last" || model.newTaskList == "inbox" ? model.newTaskList : name(model.newTaskList)), default \(name(model.defaultListId))")
                case "calendarevents":
                    let model = AppModel.shared
                    print("debug: calendar events \(model.showCalendarEvents ? "on" : "off"), access \(SystemCalendars.shared.access), calendars \(model.eventCalendars.count), hidden \(model.hiddenCalendars.count)")
                case "events":
                    let model = AppModel.shared
                    if !argument.isEmpty {
                        let dayStart = Calendar.current.startOfDay(for: Date())
                        let raw = argument.split(separator: ",").enumerated().map { index, item in
                            let parts = item.split(separator: "=", maxSplits: 1).map(String.init)
                            let clock = parts[0].split(separator: ":").compactMap { Int($0) }
                            let start = parts[0] == "y" ? dayStart.addingTimeInterval(-7200)
                                : dayStart.addingTimeInterval(TimeInterval((clock.first ?? 0) * 3600 + (clock.count > 1 ? clock[1] : 0) * 60))
                            return RawEvent(id: "\(index)", title: parts.count > 1 ? parts[1] : "", start: start, allDay: parts[0] == "-", color: .blue)
                        }
                        model.dayEvents = DayEvents.arrange(raw, dayStart: dayStart)
                    }
                    let lines = model.dayEvents.map { [$0.time, $0.title].compactMap { $0 }.joined(separator: " ") }
                    print("debug: events \(model.eventsShown ? "shown" : "not shown") \(lines)")
                case "newstart":
                    // R164: a number of days, or nothing for "Never".
                    if step.contains(":") { AppModel.shared.setNewTaskStart(UInt32(argument)) }
                    print("debug: new task start \(AppModel.shared.newTaskStart.map(String.init) ?? "never")")
                case "keepdone":
                    if argument == "day" { AppModel.shared.setKeepDone(.endOfDay) }
                    else if let seconds = UInt32(argument) { AppModel.shared.setKeepDone(.seconds(seconds: seconds)) }
                    switch AppModel.shared.keepDone {
                    case .endOfDay: print("debug: keep done day")
                    case .seconds(let seconds): print("debug: keep done \(seconds)")
                    }
                case "sound":
                    if step.contains(":") { AppModel.shared.notifySoundName = argument }
                    let chosen = AppModel.shared.notifySoundName
                    let sound = NotifySound.notification(chosen)
                    let copy = NotifySound.copy(of: chosen).map { FileManager.default.fileExists(atPath: $0.path) ? $0.path : "none" } ?? "no group"
                    print("debug: sound \(chosen.isEmpty ? "standard" : chosen), on \(AppModel.shared.notifySound), plays \(AppModel.shared.notifySoundChoice ?? "nothing"), standard \(sound == .default), copy \(copy), offered \(NotifySound.names)")
                case "leads":
                    // R36: what the stored choice of "task due at a time" means, case by case, and the choice of this Mac.
                    let cases: [(String, [Int]?, Int?, Bool)] = [
                        ("nothing stored", nil, nil, false), ("15 before the update", [15], nil, false), ("single 15 before the update", nil, 15, false),
                        ("15 after the update", [15], nil, true), ("15 and 60", [15, 60], nil, false), ("off", [], nil, false), ("single off", nil, -1, false),
                    ]
                    let lines = cases.map { "\($0.0) \(AppModel.leads(stored: $0.1, legacy: $0.2, moved: $0.3).sorted())" }
                    print("debug: leads \(lines.joined(separator: "; ")); this Mac \(AppModel.shared.notifyLeads.sorted())")
                case "notifications" where argument == "denied" || argument == "allowed":
                    // R111: gives the model the answer of the system without asking the system, and prints what Settings show for it.
                    AppModel.shared.noteNotificationAccess(argument == "denied" ? .denied : .granted, refusal: argument == "denied" ? "debug" : nil)
                    print("debug: notifications taken as \(argument), line in settings \(AppModel.shared.notificationAccess == .denied ? "shown" : "not shown")")
                case "notifications":
                    // What the system holds for the app: nothing is asked of the person and nothing is scheduled.
                    let center = UNUserNotificationCenter.current()
                    let status = await center.notificationSettings().authorizationStatus
                    let names: [UNAuthorizationStatus: String] = [.notDetermined: "not asked", .denied: "denied", .authorized: "allowed", .provisional: "provisional"]
                    let pending = await center.pendingNotificationRequests().map { request in
                        "\(request.identifier) \((request.trigger as? UNCalendarNotificationTrigger)?.nextTriggerDate().map(String.init(describing:)) ?? "no date")"
                    }
                    print("debug: notifications \(names[status] ?? "status \(status.rawValue)"), pending \(pending)")
                    // With `LISTS_DEBUG_DIR` the plan stays in the app, and the requests above are those of the installed copy.
                    if Storage.debugDirectory != nil { print("debug: notifications planned and not handed over \(Reminders.shared.withheld)") }
                    // R111: the line of Settings follows the same answer.
                    print("debug: notifications line in settings \(AppModel.shared.notificationAccess == .denied ? "shown" : "not shown")")
                    // `notifications:ask` repeats the request the app makes. Only where the answer is already
                    // there: an app that was never asked would put the dialog of the system on screen.
                    if argument == "ask", status != .notDetermined {
                        do {
                            print("debug: notifications asked, granted \(try await center.requestAuthorization(options: [.alert, .sound]))")
                        } catch {
                            print("debug: notifications asked, error \((error as NSError).domain) \((error as NSError).code): \(error.localizedDescription)")
                        }
                    }
                case "appearance":
                    if step.contains(":") {
                        AppModel.shared.appearance = argument
                    } else {
                        let looks = (NSApp.windows + [QuickEntryPanel.shared]).reduce(into: [String: String]()) {
                            $0[String(describing: type(of: $1))] = $1.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? "dark" : "light"
                        }
                        print("debug: appearance \(AppModel.shared.appearance), windows \(looks.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" })")
                    }
                case "spacing": AppModel.shared.rowSpacing = argument
                case "dock":
                    // R116: `dock:item=off`, `dock:hidden=on` and `dock:window=off` choose the way Settings do; then what holds.
                    let parts = argument.split(separator: "=").map(String.init)
                    if parts.count == 2 {
                        switch parts[0] {
                        case "item": AppModel.shared.menuBarItem = parts[1] == "on"
                        case "hidden": AppModel.shared.hiddenFromDock = parts[1] == "on"
                        case "window": AppModel.shared.windowAtLogin = parts[1] == "on"
                        default: break
                        }
                        try? await _Concurrency.Task.sleep(for: .milliseconds(500))
                    }
                    let model = AppModel.shared
                    let policy = NSApp.activationPolicy() == .regular ? "regular" : NSApp.activationPolicy() == .accessory ? "accessory" : "prohibited"
                    let bars = NSApp.windows.filter { String(describing: type(of: $0)) == "NSStatusBarWindow" }
                    let item = bars.map { "\($0.isVisible ? "visible" : "hidden") \(Int($0.frame.width))x\(Int($0.frame.height))" }
                    print("debug: dock item \(model.menuBarItem), hidden asked \(model.hiddenFromDock), out of dock \(model.outOfDock), policy \(policy), item in the menu bar \(item), window at login \(model.windowAtLogin), starts hidden \(AppDelegate.startsHidden(atLogin: AppDelegate.launchedAtLogin, windowAtLogin: model.windowAtLogin)), main menu \(NSApp.mainMenu?.items.count ?? 0) items")
                case "dockcount":
                    if step.contains(":") { AppModel.shared.dockCount = argument }
                    let model = AppModel.shared
                    print("debug: dock count \(model.dockCount), badge \(NSApp.dockTile.badgeLabel ?? "none"), today \(model.counts.today), overdue \(model.counts.overdue)")
                case "ghost":
                    ghost = true
                    for window in NSApp.windows where !(window is NSPanel) && window.styleMask.contains(.titled) { hide(window) }
                    for name in [NSPopover.willShowNotification, NSPopover.didShowNotification] {
                        NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { note in
                            MainActor.assumeIsolated {
                                let popover = note.object as? NSPopover
                                popover?.animates = false
                                // A transient popover of an app that is not active closes as soon as it is shown.
                                popover?.behavior = .applicationDefined
                                popover?.contentViewController?.view.window.map(hide)
                            }
                        }
                    }
                    NSApp.unhideWithoutActivation()
                    try? await _Concurrency.Task.sleep(for: .milliseconds(300))
                case "chips": print("debug: chip \(chip ?? "none"), popover \(popover ?? "none")")
                case "quit": NSApp.terminate(nil)
                case "scope": print("debug: scope \(AppModel.shared.scopeTitle), completed view \(AppModel.shared.showsInSidebar(.completed) ? "on" : "off")")
                case "search": print("debug: search field \(AppModel.shared.searchOpen || AppModel.shared.isSearching ? "open" : "closed"), text \"\(AppModel.shared.search)\"")
                case "menu":
                    let items = (NSApp.mainMenu?.items ?? []).flatMap { $0.submenu?.items ?? [] }
                    let item = items.first { $0.title == argument }
                    print("debug: menu \(argument) \(item.map { $0.isEnabled ? "enabled" : "disabled" } ?? "missing")")
                case "rowmenu":
                    // The menu a right click at the point would open, asked of the views without opening it.
                    let parts = argument.split(separator: "=", maxSplits: 1).map(String.init)
                    let xy = (parts.first ?? "").split(separator: ",").compactMap { Double($0) }
                    if xy.count == 2, let window = target, let root = window.contentView?.superview ?? window.contentView,
                       let event = NSEvent.mouseEvent(
                        with: .rightMouseDown, location: NSPoint(x: xy[0], y: Double(window.frame.height) - xy[1]), modifierFlags: [],
                        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                        eventNumber: 0, clickCount: 1, pressure: 1) {
                        var menu: NSMenu?
                        var view = root.hitTest(event.locationInWindow)
                        while let current = view, menu == nil {
                            menu = current.menu(for: event)
                            view = current.superview
                        }
                        menu?.update()
                        print("debug: row menu \(menu?.items.map(\.title) ?? [])")
                        if parts.count == 2, let menu, let index = menu.items.firstIndex(where: { $0.title == parts[1] }) {
                            menu.performActionForItem(at: index)
                        }
                    } else {
                        print("debug: row menu none")
                    }
                case "keychain":
                    // #241: `keychain:former=account=secret` keeps a secret the former way, in an item of its own; `save=account=secret`,
                    // `load=account` and `delete=account` are what the app does; `forget` is what a new run starts with;
                    // `wipe=account,account` removes the items of the check. Then how many items were opened since `forget`.
                    let parts = argument.split(separator: "=", maxSplits: 2).map(String.init)
                    let (account, secret) = (parts.count > 1 ? parts[1] : "", parts.count > 2 ? parts[2] : "")
                    var said = ""
                    switch parts.first ?? "" {
                    case "former": said = (try? Keychain.saveFormer(secret, account: account)) == nil ? "refused" : "kept"
                    case "save": said = (try? Keychain.save(secret, account: account)) == nil ? "refused" : "saved"
                    case "load": said = Keychain.load(account: account) ?? "none"
                    case "delete": Keychain.delete(account: account); said = "deleted"
                    case "forget": Keychain.forget(); said = "forgotten"
                    case "wipe": Keychain.wipe(formerAccounts: account.split(separator: ",").map(String.init)); said = "wiped"
                    default: break
                    }
                    print("debug: keychain \(argument) \(said), items opened \(Keychain.opened)")
                case "undostate":
                    // Whether a group of changes is still open. The undo manager closes a group only after an event taken
                    // from the queue (#230). A press of the script ends with such an event (`press`, #356), so each press is
                    // a group of its own, as with a keyboard; changes of steps that call the model directly stay in one
                    // group until the next press.
                    let manager = AppModel.shared.undoManager
                    print("debug: undo state level \(manager?.groupingLevel ?? -1), by event \(manager?.groupsByEvent == true), can undo \(manager?.canUndo == true), run loop modes \(manager?.runLoopModes.map(\.rawValue) ?? []), same as the window's \(manager === NSApp.mainWindow?.undoManager)")
                case "undo":
                    // What ⌘Z does: a hidden window has no keyboard to take the press.
                    let manager = AppModel.shared.undoManager
                    print("debug: undo \(manager?.canUndo == true ? manager?.undoActionName ?? "" : "nothing")")
                    manager?.undo()
                case "sidebar": print("debug: sidebar rows \(tableRows(in: target?.contentView?.superview))")
                case "sidebardrop", "sidebarmove", "sidebarmenu":
                    // #308: `sidebardrop:task>row` drops what a drag of the task carries on the row of the sidebar with that title,
                    // `sidebarmove:list>row` puts the list before that row the way a drag among the lists does (`end` after the last),
                    // `sidebarmenu:row` prints the items of the menu of that row.
                    let table = tables(in: target?.contentView?.superview).compactMap { $0 as? SidebarTableView }.first
                    let parts = argument.split(separator: ">", maxSplits: 1).map(String.init)
                    guard let coordinator = table?.coordinator else { print("debug: \(name) no sidebar table"); break }
                    let index = { (title: String) in coordinator.rows.firstIndex { $0.item?.title == title } }
                    if name == "sidebarmenu" {
                        print("debug: sidebar menu \(index(argument).flatMap { coordinator.menu(forRow: $0) }?.items.map(\.title) ?? [])")
                    } else if name == "sidebardrop", parts.count == 2, let row = index(parts[1]) {
                        let ids = taskId(titled: parts[0]).map(AppModel.shared.dragIds) ?? []
                        print("debug: sidebar drop \(ids.compactMap(AppModel.shared.row).map(\.title)) taken \(coordinator.drop(ids, onRow: row)), takes \(coordinator.takesTasks(row))")
                    } else if name == "sidebarmove", parts.count == 2, let list = AppModel.shared.lists.first(where: { $0.name == parts[0] }) {
                        let row = parts[1] == "end" ? (coordinator.rows.lastIndex { $0.item?.kind == .list }.map { $0 + 1 }) : index(parts[1])
                        print("debug: sidebar move \(row.map { coordinator.moveList(list.id, toRow: $0) } ?? false), lists \(AppModel.shared.lists.filter { !$0.archived && $0.id != "inbox" }.map(\.name))")
                    } else {
                        print("debug: \(name) \(argument) not understood")
                    }
                case "winid":
                    // The number of the main window, for `screencapture -l` from outside while the window is on screen.
                    print("debug: window id \(target?.windowNumber ?? 0)")
                case "sidebarrows":
                    // #308: the heights of the rows of the sidebar, its selected row, and with the sidebar of AppKit the title of each row.
                    let table = tables(in: target?.contentView?.superview).first { $0.style == .sourceList }
                    let heights = table.map { table in (0..<table.numberOfRows).map { Int(table.rect(ofRow: $0).height.rounded()) } } ?? []
                    let titles = (table as? SidebarTableView)?.coordinator?.titles ?? []
                    print("debug: sidebar heights \(heights), selected \(table?.selectedRow ?? -1), titles \(titles), first responder \(table.map { $0.window?.firstResponder === $0 } ?? false)")
                case "rowheights":
                    // R122: the height of each row of the task list, in points, the empty first row and headings among them.
                    let tables = tables(in: target?.contentView?.superview).filter { $0.style != .sourceList }
                    let heights = tables.map { table in (0..<table.numberOfRows).map { Int(table.rect(ofRow: $0).height.rounded()) } }
                    print("debug: row heights \(heights), spacing \(AppModel.shared.rowSpacing)")
                case "cards":
                    let model = AppModel.shared
                    let open = model.expanded.map(taskTitle).sorted()
                    print("debug: open \(open), selected \(model.selection.map(taskTitle) ?? "none"), draft \(model.draft != nil)")
                case "rows": print("debug: rows \(AppModel.shared.visibleIds.map(taskTitle))")
                case "origins":
                    // R72: what each row of the view says about its list and its project, and in which colour.
                    let model = AppModel.shared
                    let rows = model.sections.flatMap(\.tasks).map { task in
                        "\(task.title): \((model.mixesLists ? model.origin(of: task) : nil).map { "\($0.label) [\($0.color ?? "no colour")]" } ?? "nothing")"
                    }
                    print("debug: origins \(rows)")
                case "panel":
                    print("debug: quick entry \(QuickEntryPanel.shared.isVisible ? "shown" : "hidden"), modal \(NSApp.modalWindow.map { String(describing: type(of: $0)) } ?? "none")")
                case "quick": QuickEntryPanel.shared.present()
                case "veil":
                    // Unlike `ghost`, the app stays hidden: its windows are only made transparent, for the case they come on screen.
                    for window in NSApp.windows where !(window is NSPanel) { hide(window) }
                case "quickopen":
                    // Shown transparent and without the keyboard, and left open until `quickclose`.
                    QuickEntryPanel.debugSilent = true
                    QuickEntryPanel.shared.alphaValue = 0
                    QuickEntryPanel.shared.present()
                    try? await _Concurrency.Task.sleep(for: .milliseconds(300))
                case "quickclose":
                    QuickEntryPanel.shared.close()
                    QuickEntryPanel.shared.alphaValue = 1
                    QuickEntryPanel.debugSilent = false
                    try? await _Concurrency.Task.sleep(for: .milliseconds(300))
                case "menubarlists":
                    // What Open Lists in the menu bar window does to the app, short of opening a window through SwiftUI.
                    QuickEntryPanel.shared.menuBarWindowClosed(showLists: true)
                    NSApp.activate(ignoringOtherApps: true)
                    try? await _Concurrency.Task.sleep(for: .milliseconds(500))
                case "menubaropen", "menubarclose":
                    // A click on the menu bar item, as a person makes it: opens its window, or closes it. The windows
                    // that come on screen meanwhile are made transparent at once, the main window among them.
                    // The window takes the keyboard and makes the app active: not for a run beside a person at work.
                    guard let button = QuickEntryPanel.menuBarButton else { print("debug: no menu bar item"); break }
                    let before = Set(NSApp.windows.filter(\.isVisible).map(ObjectIdentifier.init))
                    button.performClick(nil)
                    for _ in 0..<60 {
                        for window in NSApp.windows where window.isVisible && !before.contains(ObjectIdentifier(window)) { hide(window) }
                        try? await _Concurrency.Task.sleep(for: .milliseconds(10))
                    }
                    let shown = NSApp.windows.filter { $0.isVisible }.map { String(describing: type(of: $0)) }
                    print("debug: \(name) windows on screen \(shown.sorted())")
                case "unhideapp":
                    NSApp.unhideWithoutActivation()
                    try? await _Concurrency.Task.sleep(for: .milliseconds(300))
                case "hideapp":
                    // What Hide Lists (⌘H) does.
                    NSApp.hide(nil)
                    try? await _Concurrency.Task.sleep(for: .milliseconds(300))
                case "closemain":
                    AppDelegate.mainWindow?.close()
                    try? await _Concurrency.Task.sleep(for: .milliseconds(300))
                case "showlists":
                    AppDelegate.showOrHideLists(activate: !quiet)
                    try? await _Concurrency.Task.sleep(for: .milliseconds(500))
                case "mainwindow":
                    let window = AppDelegate.mainWindow
                    let answers = [(false, false), (false, true), (true, false), (true, true)]
                        .map { "active \($0.0) in front \($0.1): \(AppDelegate.hidesOnShowKey(active: $0.0, mainInFront: $0.1) ? "hide" : "show")" }
                    print("debug: main window \(window == nil ? "none" : "there"), on screen \(window?.isVisible ?? false), minimised \(window?.isMiniaturized ?? false), key \(window?.isKeyWindow ?? false); \(answers.joined(separator: ", "))")
                case "apphidden":
                    let shown = NSApp.windows.filter { !($0 is NSPanel) && $0.canBecomeMain && $0.isVisible }.count
                    // What the window server has on screen: a hidden app may still have a window ordered in.
                    let pid = ProcessInfo.processInfo.processIdentifier
                    let listed = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
                    let onScreen = listed.filter { ($0[kCGWindowOwnerPID as String] as? Int32) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }.count
                    print("debug: app \(NSApp.isHidden ? "hidden" : "shown"), active \(NSApp.isActive), main windows in the window list \(shown), windows on screen \(onScreen), quick entry \(QuickEntryPanel.shared.isVisible ? "shown" : "hidden")")
                case "copytext", "copysecret", "copyfile":
                    let pasteboard = ClipboardNote.pasteboard
                    pasteboard.clearContents()
                    if name == "copyfile" {
                        pasteboard.writeObjects([NSURL(fileURLWithPath: argument)])
                    } else {
                        pasteboard.setString(argument, forType: .string)
                    }
                    if name == "copysecret" { pasteboard.setString("", forType: .init("org.nspasteboard.ConcealedType")) }
                case "clipnotes": AppModel.shared.clipboardNotes = argument != "off"
                case "quicknote":
                    // Shown transparent and without the keyboard, as in `quicktrace`.
                    QuickEntryPanel.debugSilent = true
                    let panel = QuickEntryPanel.shared
                    panel.alphaValue = 0
                    panel.present()
                    try? await _Concurrency.Task.sleep(for: .milliseconds(200))
                    if argument.hasPrefix("/"), let view = panel.contentView, let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
                        view.cacheDisplay(in: view.bounds, to: image)
                        try? image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: argument))
                    }
                    print("debug: quick note \"\(notesView(in: panel.contentView)?.string ?? "none")\", height \(Int(panel.frame.height))")
                    panel.close()
                    panel.alphaValue = 1
                    QuickEntryPanel.debugSilent = false
                    try? await _Concurrency.Task.sleep(for: .milliseconds(300))
                case "quicktrace":
                    QuickEntryPanel.debugSilent = true
                    let started = ProcessInfo.processInfo.systemUptime
                    let panel = QuickEntryPanel.shared
                    panel.alphaValue = 0
                    panel.present()
                    let ms = { Int((ProcessInfo.processInfo.systemUptime - started) * 1000) }
                    print("debug: trace +\(ms())ms returned  \(geometry(panel))")
                    for _ in 0..<12 {
                        try? await _Concurrency.Task.sleep(for: .milliseconds(16))
                        print("debug: trace +\(ms())ms           \(geometry(panel))")
                    }
                    panel.close()
                    panel.alphaValue = 1
                    QuickEntryPanel.debugSilent = false
                    try? await _Concurrency.Task.sleep(for: .milliseconds(300))
                case "loginitems":
                    // R115: what the system holds; `loginitems:helper=on` and the like change it first.
                    let parts = argument.split(separator: "=").map(String.init)
                    if parts.count == 2 { AppModel.shared.setLoginItem(parts[0] == "helper" ? .helper : .app, on: parts[1] == "on") }
                    AppModel.shared.reloadLoginItems()
                    let helpers = NSRunningApplication.runningApplications(withBundleIdentifier: LoginItems.helperIdentifier).filter { !$0.isTerminated }
                    print("debug: login items app \(AppModel.shared.opensAtLogin) helper \(AppModel.shared.helperAtLogin) refusal \(AppModel.shared.loginItemRefusal.values.sorted()) helper running \(helpers.map { "\($0.processIdentifier) \($0.bundleURL?.path ?? "?")" })")
                case "editmenu":
                    print("debug: main menu \(NSApp.mainMenu?.items.map(\.title) ?? []), paste \(NSApp.mainMenu?.items.contains { $0.submenu?.items.contains { $0.action == #selector(NSText.paste(_:)) } == true } == true)")
                case "helperkey":
                    // What the key of quick entry does in this program.
                    #if LISTS_HELPER
                    // Transparent and without the keyboard, as `quickopen` shows it.
                    QuickEntryPanel.debugSilent = true
                    QuickEntryPanel.shared.alphaValue = 0
                    HelperDelegate.present()
                    try? await _Concurrency.Task.sleep(for: .milliseconds(300))
                    #else
                    QuickEntryPanel.shared.toggle()
                    #endif
                case "settings": NSApp.sendAction(Selector(("showSettingsWindow:")), to: nil, from: nil)
                case "windows":
                    for window in NSApp.windows {
                        print("debug: window \(type(of: window)) titled \(window.styleMask.contains(.titled)) resizable \(window.styleMask.contains(.resizable)) visible \(window.isVisible) key \(window.isKeyWindow) frame \(NSStringFromRect(window.frame))")
                    }
                case "state":
                    let window = target
                    print("debug: key window \(window.map { type(of: $0) }.map(String.init(describing:)) ?? "none"), first responder \(window?.firstResponder.map { String(describing: type(of: $0)) } ?? "none")\((window?.firstResponder as? NSTableView)?.style == .sourceList ? " (sidebar)" : "")\((window?.firstResponder as? NSText).map { " with \"\($0.string)\"" } ?? "")\(((window?.firstResponder as? NSTextView)?.delegate as? NSTextField).map { ", field \(Int($0.frame.width))x\(Int($0.frame.height))" } ?? "")")
                case "rowshot":
                    // The row of the selected task drawn into a file, eight pixels to a point.
                    if let task = AppModel.shared.selectedTask {
                        // The cell of the task table, in a light window that is never shown.
                        let model = AppModel.shared
                        let origin = model.mixesLists ? model.origin(of: task) : nil
                        let state = TaskRowState(task: task, origin: origin, dayInHeading: model.dayInHeading(task), open: false)
                        let size = NSSize(width: 320, height: TaskTableMetrics.taskRow(metadata: state.hasMetadata, spacing: model.rowSpacing))
                        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: true)
                        window.isReleasedWhenClosed = false
                        window.appearance = NSAppearance(named: .aqua)
                        let cell = TaskRowCell(frame: NSRect(origin: .zero, size: size))
                        let page = FillView(frame: cell.frame)
                        page.color = .white
                        page.addSubview(cell)
                        window.contentView = page
                        cell.configure(state, model: model)
                        cell.layoutSubtreeIfNeeded()
                        if let image = NSBitmapImageRep(
                            bitmapDataPlanes: nil, pixelsWide: Int(size.width) * 8, pixelsHigh: Int(size.height) * 8, bitsPerSample: 8,
                            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) {
                            image.size = size
                            page.cacheDisplay(in: page.bounds, to: image)
                            try? image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: argument))
                            print("debug: row drawn, \(image.pixelsWide)x\(image.pixelsHigh) pixels, text scale \(model.textScale), design \(model.fontDesign)")
                        }
                    }
                case "sidebarcolors": checkSidebarColors()
                case "sidebarshot":
                    // The rows of the sidebar drawn into a file, four pixels to a point, from a window that is never shown:
                    // a hidden window draws no rows. The selection is not drawn.
                    let model = AppModel.shared
                    let coordinator = SidebarTable.Coordinator(model: model)
                    let rows = SidebarRow.rows(model)
                    let table = NSTableView()
                    let width: CGFloat = 240
                    coordinator.use(rows)
                    let heights = rows.indices.map { coordinator.tableView(table, heightOfRow: $0) }
                    let size = NSSize(width: width, height: heights.reduce(0, +))
                    let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: true)
                    window.isReleasedWhenClosed = false
                    window.appearance = NSAppearance(named: .aqua)
                    let page = FillView(frame: NSRect(origin: .zero, size: size))
                    page.color = .white
                    window.contentView = page
                    var top = size.height
                    for (index, height) in heights.enumerated() {
                        top -= height
                        guard let cell = coordinator.tableView(table, viewFor: nil, row: index) else { continue }
                        cell.frame = NSRect(x: 10, y: top, width: width - 20, height: height)
                        page.addSubview(cell)
                        cell.layoutSubtreeIfNeeded()
                    }
                    if let image = NSBitmapImageRep(
                        bitmapDataPlanes: nil, pixelsWide: Int(size.width) * 4, pixelsHigh: Int(size.height) * 4, bitsPerSample: 8,
                        samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) {
                        image.size = size
                        page.cacheDisplay(in: page.bounds, to: image)
                        try? image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: argument))
                        print("debug: sidebar drawn, \(rows.count) rows: \(coordinator.titles), text scale \(model.textScale), sidebar \(AppFont.sidebar(.body).pointSize), tasks \(AppFont.native(.body).pointSize)")
                    }
                case "viewicons":
                    let scopes: [Scope] = [.inbox, .today, .upcoming, .all, .completed, .wontDo, .trash]
                    let icons = scopes.compactMap { scope in scope.viewIcon.map { (scope, $0) } }
                    func column(_ scheme: ColorScheme) -> some View {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(icons, id: \.1.symbol) { icon in
                                Label { Text(icon.1.symbol) } icon: { Image(systemName: icon.1.symbol).foregroundStyle(icon.1.tint) }
                            }
                        }
                        .padding(10).frame(width: 220, alignment: .leading)
                        .background(scheme == .dark ? Color.black : Color.white).environment(\.colorScheme, scheme)
                    }
                    let renderer = ImageRenderer(content: HStack(spacing: 0) { column(.light); column(.dark) })
                    renderer.scale = 4
                    if let image = renderer.cgImage {
                        try? NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: argument))
                    }
                    print("debug: view icons \(icons.map { "\($0.0): \($0.1.symbol)" })")
                case "winshot":
                    // The whole main window drawn into a file, hidden or not.
                    if let view = target?.contentView?.superview ?? target?.contentView, let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
                        view.cacheDisplay(in: view.bounds, to: image)
                        try? image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: argument))
                        print("debug: window drawn, \(image.pixelsWide)x\(image.pixelsHigh) pixels")
                    }
                case "settingstab": Storage.defaults.set(argument, forKey: "settingsTab")
                case "settingsshot":
                    // The settings drawn into a file from a window that is never shown: a hidden app opens no settings window.
                    let window = settingsWindow ?? {
                        let made = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 400), styleMask: [.titled], backing: .buffered, defer: false)
                        made.isReleasedWhenClosed = false
                        made.contentView = NSHostingView(rootView: SettingsView().environment(AppModel.shared))
                        settingsWindow = made
                        return made
                    }()
                    if let view = window.contentView {
                        view.layoutSubtreeIfNeeded()
                        window.setContentSize(view.fittingSize)
                        view.layoutSubtreeIfNeeded()
                        if let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
                            view.cacheDisplay(in: view.bounds, to: image)
                            try? image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: argument))
                            print("debug: settings drawn, \(image.pixelsWide)x\(image.pixelsHigh) pixels, tab \(Storage.defaults.string(forKey: "settingsTab") ?? "general")")
                        }
                    }
                case "shot":
                    // The note drawn into a file: it need not be on screen for that.
                    if let view = notesView(in: target?.contentView), let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
                        view.cacheDisplay(in: view.bounds, to: image)
                        let page = NSImage(size: view.bounds.size, flipped: false) { rect in
                            NSColor.textBackgroundColor.setFill()
                            rect.fill()
                            return image.draw(in: rect)
                        }
                        let data = page.tiffRepresentation.flatMap(NSBitmapImageRep.init(data:))?.representation(using: .png, properties: [:])
                        try? data?.write(to: URL(fileURLWithPath: argument))
                    }
                case "notes": print("debug: notes \(notesView(in: target?.contentView)?.debugState ?? "none")")
                case "caret": notesView(in: target?.contentView)?.setSelectedRange(NSRange(location: Int(argument) ?? 0, length: 0))
                case "box": print("debug: box \(argument) clicked \(notesView(in: target?.contentView)?.debugClickBox(Int(argument) ?? 0) ?? false)")
                case "noteclick": print("debug: noteclick \(argument) \(notesView(in: target?.contentView)?.debugClickText(Int(argument) ?? 0) ?? "no note")")
                default: print("debug: unknown step \(step)")
                }
                try? await _Concurrency.Task.sleep(for: .milliseconds(60))
            }
            print("debug: script finished")
            fflush(stdout)
        }
    }

    private static func checkSidebarColors() {
        let model = AppModel.shared
        let items = SidebarRow.rows(model).compactMap(\.item)
        for scope in [Scope.inbox, .today] {
            guard let item = items.first(where: { $0.scope == scope }), let tint = item.tint else {
                print("debug: missing sidebar icon for \(scope)")
                return
            }
            let cell = SidebarItemCell(frame: .zero)
            cell.configure(item, model: model)
            let icon = cell.subviews.compactMap { $0 as? NSImageView }.first
            let colors: [(NSView.BackgroundStyle, NSColor)] = [
                (.normal, NSColor(tint)), (.emphasized, .alternateSelectedControlTextColor), (.normal, NSColor(tint)),
            ]
            for (style, expected) in colors {
                cell.backgroundStyle = style
                guard icon?.contentTintColor == expected else {
                    print("debug: wrong sidebar icon colour for \(scope), style \(style.rawValue)")
                    return
                }
            }
        }
        print("debug: sidebar icon colours restored")
    }

    private static func notesView(in view: NSView?) -> MarkdownTextView? {
        guard let view else { return nil }
        return (view as? MarkdownTextView) ?? view.subviews.lazy.compactMap(notesView(in:)).first
    }

    private static var shown: [TaskItem] {
        AppModel.shared.allTasks + AppModel.shared.children.values.joined()
    }

    private static func taskTitle(_ id: String) -> String {
        shown.first { $0.id == id }?.title ?? id
    }

    private static func taskId(titled title: String) -> String? {
        shown.first { $0.title == title }?.id
    }

    /// Row counts of the tables in a window: SwiftUI draws each `List` as one, the sidebar included.
    private static func tableRows(in view: NSView?) -> [Int] {
        tables(in: view).map(\.numberOfRows)
    }

    private static func tables(in view: NSView?) -> [NSTableView] {
        guard let view else { return [] }
        return ((view as? NSTableView).map { [$0] } ?? []) + view.subviews.flatMap(tables(in:))
    }

    /// Clicks on window chrome and blank space cannot be sent to a view by name.
    private static func clickPoint(_ target: String, in window: NSWindow) -> NSPoint? {
        let tables = tables(in: window.contentView)
        let tasks = tables.first { $0 is TaskTableView } as? TaskTableView
        let sidebar = tables.first { $0 is SidebarTableView } as? SidebarTableView
        switch target {
        case "view-title":
            guard let scroll = tasks?.enclosingScrollView else { return nil }
            let bounds = scroll.convert(scroll.bounds, to: nil)
            return NSPoint(x: bounds.minX + 40, y: bounds.maxY + 18)
        case "titlebar":
            return NSPoint(x: window.frame.width / 2, y: (window.contentLayoutRect.maxY + window.frame.height) / 2)
        case "card-title":
            guard let title = window.firstResponder as? CardTitleView else { return nil }
            return title.convert(NSPoint(x: title.bounds.midX, y: title.bounds.midY), to: nil)
        case _ where target.hasPrefix("task:"):
            guard let tasks, let id = taskId(titled: String(target.dropFirst("task:".count))),
                  let index = tasks.coordinator?.rows.firstIndex(where: { $0.taskId == id }) else { return nil }
            let row = tasks.rect(ofRow: index)
            return tasks.convert(NSPoint(x: row.midX, y: row.midY), to: nil)
        case "sidebar-heading":
            guard let sidebar, let index = sidebar.coordinator?.rows.firstIndex(where: {
                if case .heading(_, _, .lists, _) = $0 { return true }
                return false
            }) else { return nil }
            let row = sidebar.rect(ofRow: index)
            return sidebar.convert(NSPoint(x: row.minX + 28, y: row.maxY - 8), to: nil)
        case "sidebar-empty", "task-empty":
            guard let table = target == "sidebar-empty" ? sidebar : tasks, table.numberOfRows > 0 else { return nil }
            let rowsEnd = table.rect(ofRow: table.numberOfRows - 1).maxY
            let visible = table.visibleRect
            guard rowsEnd < visible.maxY else { return nil }
            return table.convert(NSPoint(x: visible.midX, y: (max(rowsEnd, visible.minY) + visible.maxY) / 2), to: nil)
        default:
            return nil
        }
    }

    private static func geometry(_ panel: NSPanel) -> String {
        func field(in view: NSView) -> NSTextField? {
            if let found = view as? NSTextField, found.isEditable { return found }
            return view.subviews.lazy.compactMap(field(in:)).first
        }
        let content = panel.contentView
        let title = content.flatMap(field(in:)).map { NSStringFromRect($0.convert($0.bounds, to: nil)) } ?? "none"
        return "frame \(NSStringFromRect(panel.frame)) content \(content.map { NSStringFromRect($0.frame) } ?? "none")"
            + " fitting \(content.map { NSStringFromSize($0.fittingSize) } ?? "none") title \(title)"
            + " visible \(panel.isVisible) onscreen \(panel.occlusionState.contains(.visible)) key \(panel.isKeyWindow)"
    }

    private static func press(_ characters: String, code: UInt16, flags: NSEvent.ModifierFlags) {
        guard let window = target else { return print("debug: no key window for \(characters)") }
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            if let event = NSEvent.keyEvent(
                with: type, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, characters: characters,
                charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code) {
                // The application hands key events to its key window only; a window
                // in the background takes them directly, shortcuts as key equivalents.
                if window.isKeyWindow {
                    NSApp.sendEvent(event)
                } else if type != .keyDown || !flags.contains(.command) || !window.performKeyEquivalent(with: event) {
                    window.sendEvent(event)
                }
            }
        }
        // A press of the keyboard is an event taken from the queue, and the undo manager closes its
        // group when that event is done. A press handed over directly is not, so the group stays open
        // over the following presses, and the undo actions of a field that has closed since stay in
        // it: undoing them crashed the app (#356). An empty event through the queue ends the press.
        if let done = NSEvent.otherEvent(
            with: .applicationDefined, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber, context: nil, subtype: 0, data1: 0, data2: 0) {
            NSApp.postEvent(done, atStart: false)
        }
    }

    /// The window the script types into: the key window, or the main window of
    /// an app that was left in the background.
    static var target: NSWindow? { NSApp.keyWindow ?? (ghost ? popoverWindow : nil) ?? silentQuickEntry ?? backgroundWindow }

    /// Quick entry while `quickopen` has it on show without the keyboard: the key presses of the script are for its card.
    private static var silentQuickEntry: NSWindow? {
        QuickEntryPanel.debugSilent && QuickEntryPanel.shared.isVisible ? QuickEntryPanel.shared : nil
    }

    /// True after `ghost`: the windows are on screen, unseen.
    private static var ghost = false

    private static func hide(_ window: NSWindow) {
        window.alphaValue = 0
        window.ignoresMouseEvents = true
    }

    /// The window of the popover that is open, if one is.
    private static var popoverWindow: NSWindow? {
        NSApp.windows.first { $0.isVisible && String(describing: type(of: $0)).contains("Popover") }
    }

    /// The settings that `settingsshot` built off screen.
    private static var settingsWindow: NSWindow?

    /// The date editor that `dateeditor` built off screen.
    private static var dateEditor: NSWindow?

    private static func editorWindow(value: String?) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let editor = DatePopoverView(title: "debug", value: value) { print("debug: date applied \($0 ?? "none")") }
        window.contentView = editor
        window.makeFirstResponder(editor.calendarPicker)
        window.contentView?.layoutSubtreeIfNeeded()
        return window
    }

    private static func datePickers(in view: NSView?) -> [NSDatePicker] {
        guard let view else { return [] }
        return ((view as? NSDatePicker).map { [$0] } ?? []) + view.subviews.flatMap(datePickers(in:))
    }

    /// The main window of an app that a quiet script left hidden. `canBecomeMain`
    /// is false for it, so it is told by its look.
    static var backgroundWindow: NSWindow? {
        guard ProcessInfo.processInfo.environment["LISTS_DEBUG_QUIET"] != nil else { return nil }
        return NSApp.windows.first { !($0 is NSPanel) && $0.styleMask.contains(.resizable) }
    }
}
#endif
