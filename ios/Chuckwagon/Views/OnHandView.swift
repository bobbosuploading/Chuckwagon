import SwiftUI

/// What the household has at home: proteins in the freezer, a bag of rice, half a bag of spinach.
/// Shared like the shopping list (same household), and read by "Cook from what I have" when
/// building a plan. Items marked "Use soon" start picked there.
struct OnHandView: View {
    @Environment(HouseholdList.self) private var list
    @Environment(\.dismiss) private var dismiss
    /// Shown as a sheet with a Done button; false when pushed.
    var showsDone = false

    @State private var newItem = ""
    @State private var newNote = ""
    @State private var editing: HouseholdList.OnHandItem?
    @State private var message: String?
    @State private var scanning = false
    @FocusState private var adding: Bool

    private var groups: [(String, [HouseholdList.OnHandItem])] {
        let grouped = Dictionary(grouping: list.onHand) { $0.kind.isEmpty ? "Other" : $0.kind }
        return HouseholdList.onHandKinds.compactMap { kind in grouped[kind].map { (kind, Self.oldestFirst($0)) } }
    }

    /// Food closest to its typical date first; food with no guide after, by name.
    static func oldestFirst(_ items: [HouseholdList.OnHandItem]) -> [HouseholdList.OnHandItem] {
        let now = Date()
        let left = Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0.freshness(now: now)?.daysLeft ?? Int.max) })
        return items.sorted { a, b in
            (left[a.id] ?? Int.max, a.text.lowercased()) < (left[b.id] ?? Int.max, b.text.lowercased())
        }
    }

    var body: some View {
        List {
            Section {
                HStack {
                    TextField("Add food you have, like pork butt", text: $newItem)
                        .focused($adding)
                        .submitLabel(newItem.isEmpty ? .done : .next)
                        .onSubmit { addTyped() }
                    Button { scanning = true } label: {
                        Image(systemName: "barcode.viewfinder").font(.title2)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Scan a barcode")
                }
                if !newItem.isEmpty {
                    HStack {
                        TextField("How much? Like 3 lb (optional)", text: $newNote)
                            .onSubmit { addTyped() }
                        Button { addTyped() } label: {
                            Image(systemName: "plus.circle.fill").font(.title2)
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Add")
                    }
                }
            } footer: {
                if let message { Text(message) }
            }

            if list.loading && list.onHand.isEmpty {
                Section { ProgressView().frame(maxWidth: .infinity) }
            } else if list.onHand.isEmpty {
                Section {
                    Text("Keep track of what's in your fridge, freezer and pantry, and \"Cook from what I have\" can build meals around it. Type food above, scan a barcode, or tap \"Move to on hand\" on the shopping list after you shop.")
                        .font(Theme.body(.footnote))
                        .foregroundStyle(Theme.ink.opacity(0.65))
                }
            }

            ForEach(groups, id: \.0) { kind, items in
                Section(kind) {
                    ForEach(items) { row($0) }
                }
            }

            if !list.onHand.isEmpty {
                Section {
                    Text(list.isShared
                         ? "Shared with \(list.othersText). Tap the flame to mark food that needs cooking soon; plans that cook from what you have start with it picked. Swipe left when it's used up, or right to put it back on the shopping list."
                         : "Tap the flame to mark food that needs cooking soon; plans that cook from what you have start with it picked. Swipe left when it's used up, or right to put it back on the shopping list. Share your shopping list and this list comes along.")
                        .font(Theme.body(.footnote))
                        .foregroundStyle(Theme.ink.opacity(0.65))
                    Text("\"Use in 2 days\" and \"Past typical date\" come from the USDA's usual shelf lives, counted from the day you added the food. They're a guide, not an expiration date, so check food before you eat it. Food 2 days from its date counts as \"use soon\" when you cook from what you have. Tap an item to change where it's kept or set your own days.")
                        .font(Theme.body(.footnote))
                        .foregroundStyle(Theme.ink.opacity(0.65))
                }
            }
        }
        .creamBackground()
        .scrollDismissesKeyboard(.immediately)
        .keyboardDoneButton()
        .font(Theme.body())
        .foregroundStyle(Theme.ink)
        .navigationTitle("On hand")
        .toolbar {
            if showsDone { Button("Done") { dismiss() } }
        }
        .sheet(isPresented: $scanning) { BarcodeScanView(toOnHand: true) }
        .sheet(item: $editing) { item in
            EditOnHandSheet(item: item)
                .presentationDetents([.medium, .large])
        }
    }

    private func row(_ item: HouseholdList.OnHandItem) -> some View {
        HStack(spacing: 12) {
            Button {
                editing = item
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.text)
                    if let detail = detail(item) {
                        Text(detail).font(.caption).foregroundStyle(.secondary)
                    }
                    if let status = item.freshness(), let flag = status.flag {
                        FreshnessFlag(text: flag, level: status.level, frozen: status.storage == .freezer)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Button {
                list.setUseSoon(item, !item.useSoon)
            } label: {
                Image(systemName: item.useSoon ? "flame.fill" : "flame")
                    .font(.title3)
                    .foregroundStyle(item.useSoon ? Theme.red : Theme.ink.opacity(0.3))
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(item.useSoon ? "Don't need to use \(item.text) soon" : "Use \(item.text) soon")
        }
        .swipeActions(edge: .trailing) {
            Button(role: .destructive) { list.deleteOnHand([item]) } label: { Label("Used up", systemImage: "trash") }
        }
        .swipeActions(edge: .leading) {
            Button {
                Task {
                    do {
                        try await list.restock(item)
                        message = "\(item.text) is on the shopping list."
                    } catch {
                        message = Backend.friendlyMessage(for: error)
                    }
                }
            } label: { Label("Buy more", systemImage: "cart.badge.plus") }
            .tint(Theme.sage)
        }
    }

    /// "3 lb · use soon · added Nov 26 by Sam"
    private func detail(_ item: HouseholdList.OnHandItem) -> String? {
        var parts: [String] = []
        if !item.note.isEmpty { parts.append(item.note) }
        if item.useSoon { parts.append("use soon") }
        var added = item.createdAt.map { "added \(Self.dayText($0))" } ?? ""
        if list.isShared, let who = list.name(for: item.addedBy) ?? (item.addedByName.isEmpty ? nil : item.addedByName) {
            added += added.isEmpty ? "added by \(who)" : " by \(who)"
        }
        if !added.isEmpty { parts.append(added) }
        if item.storage == "Freezer" && item.kind != "Frozen" { parts.append("in the freezer") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// "today", "yesterday", "Nov 26"
    static func dayText(_ date: Date) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return "today" }
        if calendar.isDateInYesterday(date) { return "yesterday" }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }

    private func addTyped() {
        let text = newItem
        let note = newNote
        guard !text.trimmingCharacters(in: .whitespaces).isEmpty else {
            adding = false
            return
        }
        newItem = ""
        newNote = ""
        adding = true
        Task {
            do {
                let added = try await list.addOnHand(text, note: note)
                message = added ? nil : "\(text.trimmingCharacters(in: .whitespaces)) is already on hand\(note.isEmpty ? "" : "; updated how much")."
            } catch {
                newItem = text
                newNote = note
                message = Backend.friendlyMessage(for: error)
            }
        }
    }
}

/// Change an on-hand item's name, amount, group or "use soon".
private struct EditOnHandSheet: View {
    @Environment(HouseholdList.self) private var list
    @Environment(\.dismiss) private var dismiss
    let item: HouseholdList.OnHandItem
    @State private var text = ""
    @State private var note = ""
    @State private var kind = ""
    @State private var useSoon = false
    /// "" while it's still the guess.
    @State private var storage = ""
    @State private var added = Date()
    @State private var ownDays = false
    @State private var days = 7

    /// The item as it would be saved, for the live freshness line.
    private var draft: HouseholdList.OnHandItem {
        var d = item
        d.text = text
        d.kind = kind
        d.storage = storage
        d.createdAt = added
        d.keepDays = ownDays ? days : 0
        return d
    }

    var body: some View {
        NavigationStack {
            Form {
                TextField("Food", text: $text)
                TextField("How much, like 3 lb or half a bag", text: $note)
                Picker("Kind", selection: $kind) {
                    ForEach(HouseholdList.onHandKinds, id: \.self) { Text($0).tag($0) }
                }
                Toggle("Use soon", isOn: $useSoon)
                Section {
                    Picker("Kept in", selection: Binding(
                        get: { draft.storagePlace.rawValue },
                        set: { storage = $0 }
                    )) {
                        ForEach(ShelfLife.Storage.allCases) { Text($0.rawValue).tag($0.rawValue) }
                    }
                    DatePicker("Added", selection: $added, in: ...Date(), displayedComponents: .date)
                    Toggle("Set my own days", isOn: $ownDays.animation())
                    if ownDays {
                        Stepper("Keeps \(days) day\(days == 1 ? "" : "s")", value: $days, in: 1...HouseholdList.maxKeepDays)
                    }
                } header: {
                    Text("Freshness")
                } footer: {
                    Text(freshnessText)
                }
                Section {
                    Button("Used up (take it off)", role: .destructive) {
                        list.deleteOnHand([item])
                        dismiss()
                    }
                }
            }
            .creamBackground()
            .navigationTitle("On hand")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        list.editOnHand(item, text: text, note: note, kind: kind, useSoon: useSoon,
                                        storage: storage, keepDays: ownDays ? days : 0,
                                        added: Calendar.current.isDate(added, inSameDayAs: item.createdAt ?? added) ? nil : added)
                        dismiss()
                    }
                    .disabled(text.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear {
                text = item.text
                note = item.note
                kind = item.kind.isEmpty ? HouseholdList.guessKind(item.text) : item.kind
                useSoon = item.useSoon
                storage = item.storage
                added = item.createdAt ?? Date()
                ownDays = item.keepDays > 0
                days = item.keepDays > 0 ? item.keepDays : (item.guideDays ?? 7)
            }
        }
    }

    /// "Usually keeps about 1 week in the pantry. Good until about Dec 3."
    private var freshnessText: String {
        let d = draft
        var lines: [String] = []
        if let guide = d.guideDays {
            lines.append("Usually keeps \(ShelfLife.spanText(guide)) \(d.storagePlace.phrase) (USDA guide).")
        } else if ShelfLife.guide(for: text) != nil {
            lines.append("Not usually kept \(d.storagePlace.phrase), so there's no guide here. Set your own days if you'd like.")
        } else {
            lines.append("No guide for this food yet. Set your own days and we'll flag it when it's close.")
        }
        if let status = d.freshness() {
            let date = status.due.formatted(.dateTime.month(.abbreviated).day())
            if status.storage == .freezer {
                lines.append("Best quality until about \(date). Frozen food stays safe longer than that.")
            } else {
                lines.append(status.daysLeft < 0 ? "Its typical date was about \(date)." : "Good until about \(date).")
            }
        }
        return lines.joined(separator: " ")
    }
}

/// The small yellow or red note under an item that's near or past its typical date.
struct FreshnessFlag: View {
    let text: String
    let level: ShelfLife.Status.Level
    var frozen = false

    var body: some View {
        // A darker mustard so the words read on the cream background.
        let color: Color = frozen ? Theme.ink.opacity(0.55) : (level == .past ? Theme.red : Color(red: 0.62, green: 0.40, blue: 0.02))
        Label(text, systemImage: level == .past ? "exclamationmark.circle.fill" : "clock.fill")
            .font(.caption.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.12), in: Capsule())
    }
}
