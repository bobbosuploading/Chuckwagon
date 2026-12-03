import FirebaseFunctions
import SwiftUI

/// "Compare prices" on the shopping list: prices what's left to buy at a few nearby stores,
/// lets the shopper pick where to buy each item (cheapest is picked to start), then sends
/// each store's items on: Kroger straight into the cart, other stores as a list to share,
/// and Amazon or Walmart as a search for each item.
///
/// Prices come only from data Chuckwagon has for that store (functions/src/comparePrices.ts).
/// Amazon is never priced: Amazon allows its prices only through its product API, which
/// opens to an Associates account after it has made sales.
struct ComparePricesView: View {
    @Environment(HouseholdList.self) private var list
    @Environment(Preferences.self) private var prefs
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var nearby: [Store] = []
    @State private var chosenStores: Set<String> = []
    @State private var loadingStores = true
    @State private var comparing = false
    @State private var result: CompareResult?
    /// Where to buy each item, by list item id: a store id, or `AmazonLinks.choice`.
    @State private var choice: [String: String] = [:]
    @State private var message: String?
    @State private var busyStore: String?
    @State private var alert: (title: String, body: String)?

    /// The "Skip for now" choice: left out of totals and sending, and left alone on the list.
    static let skip = "skip"
    static let maxStores = 5
    static let maxItems = 40

    private var toBuy: [HouseholdList.Item] { Array(list.items.filter { !$0.checked }.prefix(Self.maxItems)) }

    var body: some View {
        NavigationStack {
            List {
                if let result {
                    resultSections(result)
                } else {
                    storePicker
                }
            }
            .creamBackground()
            .font(Theme.body())
            .foregroundStyle(Theme.ink)
            .navigationTitle("Compare prices")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                if result != nil {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Stores") { result = nil }
                    }
                }
            }
            .task { await loadStores() }
            .alert(alert?.title ?? "", isPresented: Binding(get: { alert != nil }, set: { if !$0 { alert = nil } })) {
                Button("OK") { alert = nil }
            } message: {
                Text(alert?.body ?? "")
            }
        }
    }

    // MARK: Store picker

    @ViewBuilder private var storePicker: some View {
        Section {
            if loadingStores {
                ProgressView().frame(maxWidth: .infinity)
            } else if nearby.isEmpty {
                Text("No stores near you yet. Set your ZIP code in Settings.")
                    .font(Theme.body(.footnote)).foregroundStyle(Theme.ink.opacity(0.65))
            }
            ForEach(nearby, id: \.id) { store in
                let id = store.id ?? ""
                Button {
                    if chosenStores.contains(id) { chosenStores.remove(id) }
                    else if chosenStores.count < Self.maxStores { chosenStores.insert(id) }
                } label: {
                    HStack {
                        Image(systemName: chosenStores.contains(id) ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(chosenStores.contains(id) ? Theme.sage : Theme.ink.opacity(0.35))
                        Text(store.name).foregroundStyle(Theme.ink)
                        Spacer()
                    }
                }
            }
        } header: {
            Text("Compare at (up to \(Self.maxStores))")
        } footer: {
            Text("Prices come from each store's own prices and shoppers' receipts. Some items may not have a price at every store yet.")
        }

        Section {
            Button {
                Task { await compare() }
            } label: {
                HStack {
                    Spacer()
                    if comparing { ProgressView() } else {
                        Text("Compare \(toBuy.count) item\(toBuy.count == 1 ? "" : "s")")
                            .font(Theme.body(.headline, weight: .semibold))
                    }
                    Spacer()
                }
            }
            .disabled(comparing || chosenStores.isEmpty || toBuy.isEmpty)
        } footer: {
            if let message { Text(message) }
            else if toBuy.isEmpty { Text("Add items to your shopping list first.") }
            else if list.items.filter({ !$0.checked }).count > Self.maxItems {
                Text("Only the first \(Self.maxItems) items are compared.")
            }
        }
    }

    // MARK: Results

    @ViewBuilder private func resultSections(_ result: CompareResult) -> some View {
        Section {
            ForEach(result.stores, id: \.storeId) { store in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(store.storeName).font(Theme.body(.subheadline, weight: .semibold))
                        Text("\(store.priced) of \(result.items.count) items priced")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Text(store.priced == 0 ? "No prices" : store.total.dollars)
                        .font(Theme.body(.subheadline, weight: .semibold))
                }
            }
            HStack {
                Text("Your picks").font(Theme.body(.subheadline, weight: .bold))
                Spacer()
                Text(pickedTotal(result).dollars).font(Theme.body(.subheadline, weight: .bold)).foregroundStyle(Theme.sage)
            }
        } header: {
            Text("Totals")
        } footer: {
            Text("A store's total only counts the items it has a price for. \"Your picks\" adds up the price at the store you chose for each item. Amazon items aren't counted, since Amazon prices aren't shown.")
        }

        Section {
            ForEach(rows(result)) { row in
                itemRow(item: row.item, compared: row.compared, result: result)
            }
        } header: {
            Text("Pick where to buy")
        } footer: {
            Text("The cheapest price is picked to start. Tap another store to buy it there instead, or \"Skip for now\" to leave it out.")
        }

        sendSection(result)
    }

    /// The list items that were sent, in the same order as the result.
    private func toBuyMatched(_ result: CompareResult) -> [HouseholdList.Item] {
        Array(sentItems.prefix(result.items.count))
    }
    @State private var sentItems: [HouseholdList.Item] = []

    private struct Row: Identifiable {
        let item: HouseholdList.Item
        let compared: CompareResult.Item
        var id: String { item.id }
    }
    private func rows(_ result: CompareResult) -> [Row] {
        zip(toBuyMatched(result), result.items).map { Row(item: $0, compared: $1) }
    }

    /// One item and the price at the place it'll be bought (nil for Amazon or no price).
    private struct Pick: Identifiable {
        let item: HouseholdList.Item
        let price: CompareResult.Price?
        var id: String { item.id }
    }
    private struct Group: Identifiable {
        let id: String
        let picks: [Pick]
    }

    private func itemRow(item: HouseholdList.Item, compared: CompareResult.Item, result: CompareResult) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(item.text).font(Theme.body(.subheadline, weight: .semibold))
            if !item.note.isEmpty { Text(item.note).font(.caption).foregroundStyle(.secondary) }
            ForEach(compared.prices, id: \.storeId) { price in
                optionRow(
                    picked: choice[item.id] == price.storeId,
                    title: storeName(price.storeId, result),
                    detail: price.detail,
                    amount: price.lineTotal.dollars,
                    cheapest: price.storeId == compared.prices.first?.storeId
                ) { choice[item.id] = price.storeId }
            }
            if compared.prices.isEmpty {
                Text("No store prices for this yet.").font(.caption).foregroundStyle(.secondary)
            }
            ForEach(compared.coupons ?? [], id: \.storeId) { coupon in
                couponRow(coupon, storeName: storeName(coupon.storeId, result))
            }
            optionRow(picked: choice[item.id] == AmazonLinks.choice, title: "Amazon", detail: "Price shown on Amazon",
                      amount: nil, cheapest: false) { choice[item.id] = AmazonLinks.choice }
            optionRow(picked: choice[item.id] == Self.skip, title: "Skip for now", detail: "Stays on your list",
                      amount: nil, cheapest: false) { choice[item.id] = Self.skip }
        }
        .padding(.vertical, 4)
    }

    /// A digital coupon at one of the stores: what it is, where to clip it, and the price after it.
    private func couponRow(_ coupon: CompareResult.Coupon, storeName: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "ticket.fill").foregroundStyle(Theme.mustard)
            VStack(alignment: .leading, spacing: 1) {
                Text("\(storeName) coupon: \(coupon.headline)")
                    .font(Theme.body(.footnote, weight: .semibold)).foregroundStyle(Theme.ink)
                    .lineLimit(3)
                Text(coupon.clip).font(.caption2).foregroundStyle(.secondary)
            }
            Spacer()
            if let after = coupon.priceAfter {
                VStack(alignment: .trailing, spacing: 0) {
                    Text(after.dollars).font(Theme.body(.footnote, weight: .semibold)).foregroundStyle(Theme.sage)
                    Text("after coupon").font(.caption2).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.leading, 2)
    }

    private func optionRow(picked: Bool, title: String, detail: String, amount: String?, cheapest: Bool,
                           action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: picked ? "largecircle.fill.circle" : "circle")
                    .foregroundStyle(picked ? Theme.red : Theme.ink.opacity(0.35))
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 6) {
                        Text(title).font(Theme.body(.footnote, weight: .semibold)).foregroundStyle(Theme.ink)
                        if cheapest {
                            Text("Cheapest").font(.caption2.bold()).foregroundStyle(Theme.sage)
                        }
                    }
                    Text(detail).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                }
                Spacer()
                if let amount { Text(amount).font(Theme.body(.footnote, weight: .semibold)).foregroundStyle(Theme.ink) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: Send

    /// Chosen items grouped by where they'll be bought, stores first, Amazon last.
    private func sendGroups(_ result: CompareResult) -> [Group] {
        var byStore: [String: [Pick]] = [:]
        for row in rows(result) {
            guard let place = choice[row.item.id] else { continue }
            byStore[place, default: []].append(Pick(item: row.item, price: row.compared.prices.first { $0.storeId == place }))
        }
        let order = result.stores.map(\.storeId) + [AmazonLinks.choice]
        return order.compactMap { id in byStore[id].map { Group(id: id, picks: $0) } }
    }

    @ViewBuilder private func sendSection(_ result: CompareResult) -> some View {
        let groups = sendGroups(result)
        if !groups.isEmpty {
            Section {
                ForEach(groups) { group in
                    if group.id == AmazonLinks.choice {
                        ForEach(group.picks) { pick in
                            Button {
                                if let url = AmazonLinks.search(SendToCart.searchTerm(pick.item.text)) { openURL(url) }
                            } label: {
                                sendRow(icon: "magnifyingglass", title: "Find \(pick.item.text) on Amazon", detail: "Opens Amazon")
                            }
                        }
                    } else {
                        storeSendRow(storeId: group.id, name: storeName(group.id, result), items: group.picks)
                    }
                }
                Button {
                    saveStoresToList(result)
                } label: {
                    sendRow(icon: "list.bullet", title: "Show stores on my list", detail: "Adds \"at H-E-B\" and so on to each item")
                }
            } header: {
                Text("Send or share")
            } footer: {
                Text("Prices in the cart may differ a little. Chuckwagon may earn a small commission from some store links, at no cost to you.")
            }
        }
    }

    @ViewBuilder private func storeSendRow(storeId: String, name: String, items: [Pick]) -> some View {
        let count = "\(items.count) item\(items.count == 1 ? "" : "s")"
        switch SendToCart.route(forStoreId: storeId) {
        case .kroger(let locationId):
            Button {
                Task { await sendToKroger(storeId: storeId, locationId: locationId, items: items) }
            } label: {
                sendRow(icon: "cart.fill.badge.plus", title: "Add to my \(name) cart", detail: count, busy: busyStore == storeId)
            }
            .disabled(busyStore != nil)
        case .walmart:
            ForEach(items) { pick in
                Button {
                    if let url = WalmartLinks.search(SendToCart.searchTerm(pick.item.text)) { openURL(url) }
                } label: {
                    sendRow(icon: "magnifyingglass", title: "Find \(pick.item.text) at Walmart", detail: "Opens Walmart")
                }
            }
        default:
            ShareLink(item: shareText(name: name, items: items)) {
                sendRow(icon: "square.and.arrow.up", title: "Share \(name) list", detail: count)
            }
        }
    }

    private func sendRow(icon: String, title: String, detail: String, busy: Bool = false) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon).foregroundStyle(Theme.red).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(Theme.body(.subheadline, weight: .semibold)).foregroundStyle(Theme.ink)
                Text(detail).font(Theme.body(.caption)).foregroundStyle(Theme.ink.opacity(0.6))
            }
            Spacer()
            if busy { ProgressView() }
            else { Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tertiary) }
        }
    }

    private func shareText(name: String, items: [Pick]) -> String {
        var lines = ["\(name) list from Chuckwagon", ""]
        for pick in items {
            let item = pick.item, price = pick.price
            var line = "- \(item.text)"
            if !item.note.isEmpty { line += " (\(item.note))" }
            if let price { line += " · about \(price.lineTotal.dollars)" }
            lines.append(line)
        }
        return lines.joined(separator: "\n")
    }

    private func sendToKroger(storeId: String, locationId: String, items: [Pick]) async {
        busyStore = storeId
        defer { busyStore = nil }
        // Search Kroger for the product we priced, so the cart gets the same thing.
        let listItems = items.map { pick in
            let item = pick.item, price = pick.price
            return MealPlan.ListItem(aisle: item.aisle, item: price?.product ?? item.text,
                              buyCount: price.map { $0.perLb ? 1 : max(1, Int($0.quantity.rounded())) } ?? 1,
                              quantityNote: item.note, onSale: false, forMeals: [])
        }
        do {
            let result = try await SendToCart.addToKrogerCart(items: listItems, locationId: locationId)
            var body = "Added \(result.added.count) item\(result.added.count == 1 ? "" : "s") to your Kroger cart for pickup. Open the Kroger app to check out."
            if !result.notFound.isEmpty { body += "\n\nCouldn't find: \(result.notFound.joined(separator: ", "))." }
            // What went into the cart moves to "In the cart" on the list; everything else stays put.
            for (pick, sent) in zip(items, listItems) where result.added.contains(sent.item) {
                list.setChecked(pick.item, true)
            }
            if !result.added.isEmpty { body += "\n\nThose items moved to \"In the cart\" on your shopping list." }
            alert = (result.added.isEmpty ? "Nothing added" : "In your cart", body)
        } catch SendToCart.CartError.notConnected {
            do {
                try await SendToCart.connectKroger()
                await sendToKroger(storeId: storeId, locationId: locationId, items: items)
            } catch SendToCart.CartError.cancelled {
            } catch {
                alert = ("Couldn't connect Kroger", error.localizedDescription)
            }
        } catch {
            alert = ("Couldn't send the list", error.localizedDescription)
        }
    }

    private func saveStoresToList(_ result: CompareResult) {
        var changed = 0
        for item in toBuyMatched(result) {
            guard let id = choice[item.id], id != Self.skip else { continue }
            let name = id == AmazonLinks.choice ? "Amazon" : storeName(id, result)
            if item.storeName != name { list.setStore(item, storeName: name); changed += 1 }
        }
        alert = ("Saved", changed == 0 ? "Your list already shows these stores." : "Your list now shows where to buy \(changed) item\(changed == 1 ? "" : "s").")
    }

    // MARK: Helpers

    private func storeName(_ id: String, _ result: CompareResult) -> String {
        result.stores.first { $0.storeId == id }?.storeName ?? id
    }

    private func pickedTotal(_ result: CompareResult) -> Double {
        sendGroups(result).flatMap(\.picks).compactMap { $0.price?.lineTotal }.reduce(0, +)
    }

    private func loadStores() async {
        guard loadingStores else { return }
        defer { loadingStores = false }
        let all = (try? await Backend.stores()) ?? []
        // The closest store of each chain, so the comparison is between chains.
        var seen = Set<String>()
        nearby = prefs.nearbyClosestFirst(all).filter { $0.id != nil && seen.insert($0.chain).inserted }
        chosenStores = Set(nearby.prefix(4).compactMap(\.id))
    }

    private func compare() async {
        comparing = true
        message = nil
        defer { comparing = false }
        let items = toBuy
        let storeIds = nearby.compactMap(\.id).filter(chosenStores.contains)
        do {
            let r = try await CompareResult.fetch(storeIds: storeIds, items: items)
            sentItems = items
            var picks: [String: String] = [:]
            for (item, compared) in zip(items, r.items) {
                picks[item.id] = compared.prices.first?.storeId ?? AmazonLinks.choice
            }
            choice = picks
            result = r
        } catch {
            message = Backend.friendlyMessage(for: error)
        }
    }
}

/// What compareShoppingList sends back.
struct CompareResult: Decodable {
    struct StoreTotal: Decodable {
        var storeId: String
        var storeName: String
        var chain: String
        var priced: Int
        var total: Double
    }
    struct Price: Decodable {
        var storeId: String
        var product: String
        var size: String?
        var unitPrice: Double
        var perLb: Bool
        var quantity: Double
        var lineTotal: Double
        var source: String
        var onSale: Bool

        /// "Hill Country Fare Garlic · 3 ct · on sale · $0.98 each"
        var detail: String {
            var parts = [product]
            if let size, !size.isEmpty { parts.append(size) }
            if onSale { parts.append("on sale") }
            parts.append(perLb ? "\(unitPrice.dollars)/lb x \(quantity.formatted()) lb"
                               : quantity > 1 ? "\(Int(quantity)) x \(unitPrice.dollars)" : "\(unitPrice.dollars) each")
            if source == "receipt" { parts.append("from a receipt") }
            return parts.joined(separator: " · ")
        }
    }
    /// A digital coupon at one of the stores that fits this item.
    struct Coupon: Decodable {
        var storeId: String
        var name: String
        var text: String
        /// Dollars off, when it's a plain "Save $X".
        var savings: Double?
        /// "Clip it in the H-E-B app or on heb.com"
        var clip: String
        /// The store's price for the item minus the coupon, when both are known.
        var priceAfter: Double?

        /// "Save $1 on Colgate Total Toothpaste" when the amount is known, else the coupon's own words.
        var headline: String {
            if let savings { return "Save \(savings.dollars) on \(name)" }
            return text.isEmpty ? name : "\(name): \(text)"
        }
    }
    struct Item: Decodable {
        var text: String
        var prices: [Price]
        /// Missing from servers before coupons were added.
        var coupons: [Coupon]?
    }
    var stores: [StoreTotal]
    var items: [Item]

    static func fetch(storeIds: [String], items: [HouseholdList.Item]) async throws -> CompareResult {
        let payload: [String: Any] = [
            "storeIds": storeIds,
            "items": items.map { ["text": $0.text, "note": $0.note] },
        ]
        let callable = Functions.functions().httpsCallable("compareShoppingList")
        callable.timeoutInterval = 120
        let result = try await callable.call(payload)
        let data = try JSONSerialization.data(withJSONObject: result.data)
        return try JSONDecoder().decode(CompareResult.self, from: data)
    }
}

/// Amazon search links. Prices aren't shown (see ComparePricesView), only a search for the item.
enum AmazonLinks {
    static let choice = "amazon"
    /// Amazon Associates tracking tag (ends in -20). Empty until the account exists; links
    /// work the same either way.
    static let associateTag = ""

    static func search(_ term: String) -> URL? {
        var comps = URLComponents(string: "https://www.amazon.com/s")!
        comps.queryItems = [.init(name: "k", value: term)]
        if !associateTag.isEmpty { comps.queryItems?.append(.init(name: "tag", value: associateTag)) }
        return comps.url
    }
}

enum WalmartLinks {
    static func search(_ term: String) -> URL? {
        var comps = URLComponents(string: "https://www.walmart.com/search")!
        comps.queryItems = [.init(name: "q", value: term)]
        return comps.url
    }
}
