import Foundation

/// Typical shelf lives for common food, so the on-hand list can say when something is getting
/// old. The days follow the USDA's FoodKeeper guidance (fsis.usda.gov, FoodKeeper app), rounded
/// to one number per place it's kept. They are guidelines, not expiration dates: the app always
/// says "typical" and "check it". Everything is on the phone, so it costs nothing to run.
enum ShelfLife {
    /// Where food is kept. The raw value is what's saved in Firestore (onHand.storage).
    enum Storage: String, CaseIterable, Identifiable {
        case pantry = "Pantry", fridge = "Fridge", freezer = "Freezer"
        var id: String { rawValue }
        /// "in the pantry"
        var phrase: String { "in the \(rawValue.lowercased())" }
    }

    struct Guide {
        /// Words or phrases that name the food, like "ground beef". Matched as whole words.
        let names: [String]
        let pantry: Int?
        let fridge: Int?
        let freezer: Int?
        /// Where it usually goes when the shopper hasn't said (ketchup lives in the fridge
        /// even though it's on the Pantry aisle).
        var usual: Storage? = nil

        func days(_ storage: Storage) -> Int? {
            switch storage {
            case .pantry: pantry
            case .fridge: fridge
            case .freezer: freezer
            }
        }
    }

    // swiftlint:disable line_length
    /// About 150 everyday foods. Days per place kept; nil means it isn't usually kept there
    /// (or, for the freezer, it doesn't freeze well).
    static let guides: [Guide] = [
        // Meat and poultry (raw, in the fridge unless frozen).
        Guide(names: ["ground beef", "ground turkey", "ground pork", "ground chicken", "ground meat", "ground chuck", "ground sirloin", "hamburger", "burger patty", "ground venison"], pantry: nil, fridge: 2, freezer: 120, usual: .fridge),
        Guide(names: ["chicken", "chicken breast", "chicken thigh", "thigh", "drumstick", "chicken wing", "wing", "chicken tender", "chicken leg", "leg quarter", "turkey breast", "cornish hen", "duck"], pantry: nil, fridge: 2, freezer: 270, usual: .fridge),
        Guide(names: ["whole chicken", "whole turkey", "turkey", "fryer"], pantry: nil, fridge: 2, freezer: 365, usual: .fridge),
        Guide(names: ["steak", "ribeye", "sirloin", "t-bone", "fajita", "skirt", "flank", "roast", "chuck roast", "pot roast", "brisket", "beef", "pork", "pork chop", "chop", "pork loin", "tenderloin", "pork butt", "pork shoulder", "boston butt", "rib", "spare rib", "baby back", "short rib", "lamb", "venison", "veal", "stew meat", "carne guisada"], pantry: nil, fridge: 4, freezer: 180, usual: .fridge),
        Guide(names: ["sausage", "breakfast sausage", "chorizo", "italian sausage", "bratwurst", "brat"], pantry: nil, fridge: 2, freezer: 60, usual: .fridge),
        Guide(names: ["smoked sausage", "kielbasa", "link sausage", "andouille", "hot dog", "frank", "wiener"], pantry: nil, fridge: 7, freezer: 60, usual: .fridge),
        Guide(names: ["bacon", "turkey bacon"], pantry: nil, fridge: 7, freezer: 30, usual: .fridge),
        Guide(names: ["ham", "spiral ham", "ham steak"], pantry: nil, fridge: 5, freezer: 60, usual: .fridge),
        Guide(names: ["deli meat", "lunch meat", "lunchmeat", "sliced turkey", "turkey slice", "deli turkey", "deli ham", "salami", "bologna", "pepperoni", "pastrami"], pantry: nil, fridge: 5, freezer: 60, usual: .fridge),
        Guide(names: ["jerky", "beef jerky"], pantry: 365, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["fish", "salmon", "tilapia", "catfish", "cod", "trout", "tuna steak", "mahi", "redfish", "flounder", "fish fillet"], pantry: nil, fridge: 2, freezer: 180, usual: .fridge),
        Guide(names: ["shrimp", "crab", "crawfish", "scallop", "oyster", "lobster"], pantry: nil, fridge: 2, freezer: 180, usual: .fridge),
        Guide(names: ["egg", "dozen egg"], pantry: nil, fridge: 35, freezer: nil, usual: .fridge),
        Guide(names: ["tofu"], pantry: nil, fridge: 5, freezer: 150, usual: .fridge),
        Guide(names: ["leftover", "cooked chicken", "rotisserie chicken", "cooked rice", "soup", "chili", "stew", "casserole", "pulled pork", "smoked brisket", "cooked meat"], pantry: nil, fridge: 4, freezer: 90, usual: .fridge),

        // Dairy.
        Guide(names: ["milk", "whole milk", "2% milk", "skim milk", "chocolate milk"], pantry: nil, fridge: 7, freezer: 90, usual: .fridge),
        Guide(names: ["almond milk", "oat milk", "soy milk"], pantry: nil, fridge: 7, freezer: nil, usual: .fridge),
        Guide(names: ["buttermilk"], pantry: nil, fridge: 14, freezer: 90, usual: .fridge),
        Guide(names: ["butter", "stick butter", "margarine"], pantry: nil, fridge: 60, freezer: 270, usual: .fridge),
        Guide(names: ["yogurt", "greek yogurt"], pantry: nil, fridge: 14, freezer: 60, usual: .fridge),
        Guide(names: ["sour cream"], pantry: nil, fridge: 21, freezer: nil, usual: .fridge),
        Guide(names: ["cream cheese"], pantry: nil, fridge: 14, freezer: 60, usual: .fridge),
        Guide(names: ["heavy cream", "whipping cream", "heavy whipping cream", "half and half", "half & half", "coffee creamer", "creamer"], pantry: nil, fridge: 10, freezer: 90, usual: .fridge),
        Guide(names: ["whipped topping", "cool whip", "whipped cream"], pantry: nil, fridge: 14, freezer: 120, usual: .fridge),
        Guide(names: ["cheese", "cheddar", "cheddar cheese", "colby", "monterey jack", "pepper jack", "swiss", "parmesan", "block cheese", "american cheese", "sliced cheese", "velveeta"], pantry: nil, fridge: 28, freezer: 180, usual: .fridge),
        Guide(names: ["shredded cheese", "shredded cheddar", "mexican blend", "string cheese"], pantry: nil, fridge: 21, freezer: 120, usual: .fridge),
        Guide(names: ["mozzarella", "fresh mozzarella", "cottage cheese", "ricotta", "feta", "brie", "goat cheese", "queso fresco", "queso"], pantry: nil, fridge: 7, freezer: 90, usual: .fridge),

        // Produce (whole, uncut).
        Guide(names: ["spinach", "baby spinach", "salad", "salad mix", "spring mix", "arugula", "kale", "greens", "collard", "mixed greens"], pantry: nil, fridge: 5, freezer: nil, usual: .fridge),
        Guide(names: ["lettuce", "romaine", "iceberg"], pantry: nil, fridge: 7, freezer: nil, usual: .fridge),
        Guide(names: ["tomato", "roma tomato", "cherry tomato", "grape tomato"], pantry: 5, fridge: 7, freezer: 60, usual: .pantry),
        Guide(names: ["banana"], pantry: 5, fridge: 7, freezer: 90, usual: .pantry),
        Guide(names: ["apple"], pantry: 21, fridge: 42, freezer: 240, usual: .fridge),
        Guide(names: ["orange", "lemon", "lime", "grapefruit", "clementine", "mandarin", "cutie"], pantry: 7, fridge: 21, freezer: nil, usual: .fridge),
        Guide(names: ["strawberry", "raspberry", "blackberry", "berry"], pantry: nil, fridge: 3, freezer: 240, usual: .fridge),
        Guide(names: ["blueberry"], pantry: nil, fridge: 7, freezer: 240, usual: .fridge),
        Guide(names: ["grape"], pantry: nil, fridge: 7, freezer: 240, usual: .fridge),
        Guide(names: ["avocado"], pantry: 4, fridge: 5, freezer: nil, usual: .pantry),
        Guide(names: ["peach", "plum", "nectarine", "pear", "mango", "kiwi"], pantry: 3, fridge: 5, freezer: 240, usual: .pantry),
        Guide(names: ["pineapple", "watermelon", "cantaloupe", "melon", "honeydew"], pantry: 5, fridge: 7, freezer: 240, usual: .pantry),
        Guide(names: ["onion", "yellow onion", "white onion", "red onion", "sweet onion"], pantry: 30, fridge: nil, freezer: 240, usual: .pantry),
        Guide(names: ["green onion", "scallion", "chive"], pantry: nil, fridge: 7, freezer: nil, usual: .fridge),
        Guide(names: ["potato", "russet", "red potato", "yukon gold", "baby potato"], pantry: 30, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["sweet potato", "yam"], pantry: 21, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["garlic", "garlic bulb"], pantry: 90, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["minced garlic"], pantry: nil, fridge: 90, freezer: nil, usual: .fridge),
        Guide(names: ["carrot", "baby carrot"], pantry: nil, fridge: 21, freezer: 240, usual: .fridge),
        Guide(names: ["celery"], pantry: nil, fridge: 14, freezer: nil, usual: .fridge),
        Guide(names: ["broccoli", "brussels sprout", "asparagus", "green bean", "snap pea", "snow pea", "okra"], pantry: nil, fridge: 4, freezer: 240, usual: .fridge),
        Guide(names: ["cauliflower"], pantry: nil, fridge: 7, freezer: 240, usual: .fridge),
        Guide(names: ["cabbage", "red cabbage"], pantry: nil, fridge: 14, freezer: nil, usual: .fridge),
        Guide(names: ["coleslaw mix", "slaw mix", "shredded cabbage", "bagged salad"], pantry: nil, fridge: 5, freezer: nil, usual: .fridge),
        Guide(names: ["bell pepper", "pepper", "jalapeno", "jalapeño", "poblano", "serrano", "anaheim"], pantry: nil, fridge: 7, freezer: 240, usual: .fridge),
        Guide(names: ["cucumber", "zucchini", "squash", "yellow squash", "eggplant"], pantry: nil, fridge: 5, freezer: nil, usual: .fridge),
        Guide(names: ["corn on the cob", "sweet corn", "ear of corn", "corn"], pantry: nil, fridge: 2, freezer: 240, usual: .fridge),
        Guide(names: ["mushroom"], pantry: nil, fridge: 5, freezer: nil, usual: .fridge),
        Guide(names: ["cilantro", "parsley", "basil", "fresh herb", "herb", "mint", "dill"], pantry: nil, fridge: 7, freezer: nil, usual: .fridge),
        Guide(names: ["ginger"], pantry: nil, fridge: 21, freezer: 180, usual: .fridge),
        Guide(names: ["fresh salsa", "pico de gallo", "pico", "guacamole", "hummus"], pantry: nil, fridge: 5, freezer: nil, usual: .fridge),

        // Bread and bakery.
        Guide(names: ["bread", "loaf", "white bread", "wheat bread", "sandwich bread", "bun", "hamburger bun", "hot dog bun", "roll", "dinner roll", "bagel", "english muffin", "texas toast", "sourdough", "biscuit"], pantry: 7, fridge: 14, freezer: 90, usual: .pantry),
        Guide(names: ["tortilla", "flour tortilla", "corn tortilla", "wrap", "pita", "naan"], pantry: 7, fridge: 21, freezer: 180, usual: .pantry),
        Guide(names: ["muffin", "donut", "doughnut", "cake", "pastry", "kolache", "pan dulce"], pantry: 3, fridge: 7, freezer: 90, usual: .pantry),
        Guide(names: ["pie"], pantry: 2, fridge: 4, freezer: 90, usual: .fridge),
        Guide(names: ["cookie", "cracker", "chip", "tortilla chip", "pretzel", "popcorn"], pantry: 60, fridge: nil, freezer: nil, usual: .pantry),

        // Dry goods and cans.
        Guide(names: ["rice", "white rice", "jasmine rice", "long grain rice"], pantry: 730, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["brown rice", "quinoa", "wild rice"], pantry: 180, fridge: 365, freezer: nil, usual: .pantry),
        Guide(names: ["pasta", "spaghetti", "macaroni", "noodle", "penne", "egg noodle", "elbow", "lasagna noodle"], pantry: 365, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["flour", "all purpose flour", "bread flour", "cornmeal", "masa", "masa harina", "baking mix", "bisquick", "pancake mix", "cake mix"], pantry: 240, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["sugar", "brown sugar", "powdered sugar", "salt", "honey", "syrup", "maple syrup", "corn syrup", "vinegar", "soy sauce", "baking soda", "baking powder"], pantry: 730, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["oat", "oatmeal", "grits", "cereal", "granola"], pantry: 180, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["dry bean", "dried bean", "pinto bean", "black bean", "lentil", "split pea", "bean"], pantry: 365, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["can", "canned", "canned bean", "canned tomato", "diced tomato", "tomato sauce", "tomato paste", "rotel", "canned corn", "canned vegetable", "canned soup", "canned tuna", "tuna", "canned chicken", "spam", "chili beans", "refried bean", "evaporated milk", "condensed milk", "broth", "stock", "chicken broth", "beef broth", "chicken stock", "bouillon", "soup mix"], pantry: 365, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["peanut butter", "almond butter", "nutella"], pantry: 90, fridge: 180, freezer: nil, usual: .pantry),
        Guide(names: ["nut", "pecan", "almond", "walnut", "peanut", "cashew", "sunflower seed"], pantry: 120, fridge: 365, freezer: 365, usual: .pantry),
        Guide(names: ["oil", "vegetable oil", "olive oil", "canola oil", "cooking spray", "shortening", "crisco", "lard"], pantry: 180, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["coffee", "ground coffee", "coffee bean", "tea", "tea bag"], pantry: 180, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["spice", "seasoning", "chili powder", "cumin", "paprika", "garlic powder", "onion powder", "black pepper", "oregano", "taco seasoning", "rub", "bbq rub"], pantry: 730, fridge: nil, freezer: nil, usual: .pantry),
        Guide(names: ["box mac and cheese", "mac and cheese", "ramen", "instant noodle", "rice mix", "hamburger helper", "stuffing", "instant potato"], pantry: 365, fridge: nil, freezer: nil, usual: .pantry),

        // Condiments (once opened, most belong in the fridge).
        Guide(names: ["ketchup", "bbq sauce", "barbecue sauce", "hot sauce", "worcestershire", "steak sauce", "teriyaki", "sriracha"], pantry: nil, fridge: 180, freezer: nil, usual: .fridge),
        Guide(names: ["mustard"], pantry: nil, fridge: 365, freezer: nil, usual: .fridge),
        Guide(names: ["mayonnaise", "mayo", "miracle whip", "ranch", "salad dressing", "dressing"], pantry: nil, fridge: 60, freezer: nil, usual: .fridge),
        Guide(names: ["salsa", "jarred salsa", "picante", "enchilada sauce", "pasta sauce", "spaghetti sauce", "marinara", "alfredo"], pantry: nil, fridge: 7, freezer: 120, usual: .fridge),
        Guide(names: ["jam", "jelly", "preserves"], pantry: nil, fridge: 180, freezer: nil, usual: .fridge),
        Guide(names: ["pickle", "relish", "pickled jalapeno", "olive", "sauerkraut"], pantry: nil, fridge: 90, freezer: nil, usual: .fridge),

        // Frozen food (kept frozen, freezer days are for best quality).
        Guide(names: ["frozen vegetable", "frozen veggie", "frozen fruit", "frozen berry", "frozen corn", "frozen pea", "frozen broccoli", "mixed vegetable", "pea"], pantry: nil, fridge: nil, freezer: 240, usual: .freezer),
        Guide(names: ["frozen pizza", "pizza", "frozen dinner", "tv dinner", "frozen meal", "frozen burrito", "pot pie", "frozen lasagna", "chicken nugget", "nugget", "fish stick", "corn dog", "taquito", "egg roll", "frozen waffle", "waffle", "frozen pancake"], pantry: nil, fridge: 4, freezer: 90, usual: .freezer),
        Guide(names: ["french fry", "fry", "tater tot", "hash brown", "frozen potato"], pantry: nil, fridge: nil, freezer: 240, usual: .freezer),
        Guide(names: ["ice cream", "popsicle", "frozen yogurt", "sherbet"], pantry: nil, fridge: nil, freezer: 60, usual: .freezer),
        Guide(names: ["ice"], pantry: nil, fridge: nil, freezer: nil, usual: .freezer),
    ]
    // swiftlint:enable line_length

    /// Guide names, normalized, with the guide they belong to. Built once.
    private static let index: [(words: [String], guide: Guide)] = guides.flatMap { guide in
        guide.names.map { (normalize($0), guide) }
    }

    /// Lowercased words with simple plurals taken off, so "Loaves of Bread" and "bread" match.
    static func normalize(_ text: String) -> [String] {
        let lowered = text.lowercased().replacingOccurrences(of: "&", with: " and ")
        let words = lowered.split { !($0.isLetter || $0.isNumber || $0 == "%" || $0 == "-") }
        return words.map { singular(String($0)) }
    }

    /// Words whose singular ends in "ie", so "cookies" doesn't become "cooky".
    private static let ieWords: Set<String> = ["cookie", "pie", "veggie", "brownie", "smoothie", "hoagie", "beanie"]

    private static func singular(_ w: String) -> String {
        guard w.count > 3 else { return w }
        if w.hasSuffix("loaves") { return "loaf" }
        if w.hasSuffix("ies") { return ieWords.contains(String(w.dropLast())) ? String(w.dropLast()) : String(w.dropLast(3)) + "y" }
        if w.hasSuffix("oes") { return String(w.dropLast(2)) }
        if w.hasSuffix("ches") || w.hasSuffix("shes") || w.hasSuffix("sses") || w.hasSuffix("xes") { return String(w.dropLast(2)) }
        if w.hasSuffix("ss") || w.hasSuffix("us") { return w }
        if w.hasSuffix("s") { return String(w.dropLast()) }
        return w
    }

    /// The guide for a food, or nil when we don't know it. Picks the name that ends latest in
    /// the text (English puts the food last: "chicken broth" is broth), and the longer name on a tie
    /// ("ground beef" over "beef").
    static func guide(for text: String) -> Guide? {
        let words = normalize(text)
        guard !words.isEmpty else { return nil }
        var best: (end: Int, length: Int, guide: Guide)?
        for (name, guide) in index where !name.isEmpty && name.count <= words.count {
            for start in 0...(words.count - name.count) where Array(words[start..<(start + name.count)]) == name {
                let end = start + name.count
                if best == nil || end > best!.end || (end == best!.end && name.count > best!.length) {
                    best = (end, name.count, guide)
                }
            }
        }
        return best?.guide
    }

    /// Where food probably is when the shopper hasn't said: frozen food in the freezer, then the
    /// food's usual place, then a guess from its group on the list.
    static func guessStorage(text: String, kind: String) -> Storage {
        if normalize(text).contains("frozen") || kind == "Frozen" { return .freezer }
        if let usual = guide(for: text)?.usual { return usual }
        switch kind {
        case "Protein", "Dairy", "Produce": return .fridge
        default: return .pantry
        }
    }

    /// "about 1 week", "about 3 months"
    static func spanText(_ days: Int) -> String {
        switch days {
        case ..<1: return "less than a day"
        case 1: return "about 1 day"
        case 2..<7: return "about \(days) days"
        case 7..<14: return days == 7 ? "about 1 week" : "about \(days) days"
        case 14..<30: return "about \(Int((Double(days) / 7).rounded())) weeks"
        case 30..<60: return "about 1 month"
        case 60..<365: return "about \(Int((Double(days) / 30).rounded())) months"
        case 365..<730: return "about 1 year"
        default: return "about \(days / 365) years"
        }
    }

    /// How fresh one on-hand item is likely to be.
    struct Status {
        enum Level { case fresh, soon, past }
        let level: Level
        /// Whole days until the typical date (negative once it's passed).
        let daysLeft: Int
        let due: Date
        let storage: Storage
        /// True when the shopper set the days themselves.
        let custom: Bool

        /// Close enough to its date that a plan should use it (not frozen food, which keeps).
        var needsUsingSoon: Bool { level == .soon && storage != .freezer }

        /// The short flag beside the item, or nil while it's fresh.
        var flag: String? {
            switch level {
            case .fresh: return nil
            case .soon:
                if storage == .freezer { return "Best quality ends soon" }
                switch daysLeft {
                case 0: return "Use today"
                case 1: return "Use by tomorrow"
                default: return "Use in \(daysLeft) days"
                }
            case .past:
                return storage == .freezer ? "Past best quality, still safe frozen" : "Past typical date, check it"
            }
        }
    }

    /// How many days before its date food counts as "use soon".
    static let soonDays = 2

    /// Freshness for food added on `added`, kept in `storage` for `days`, as of `now`.
    static func status(added: Date, days: Int, storage: Storage, custom: Bool, now: Date = Date(), calendar: Calendar = .current) -> Status {
        let start = calendar.startOfDay(for: added)
        let due = calendar.date(byAdding: .day, value: days, to: start) ?? start
        let left = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: due).day ?? 0
        let soon = storage == .freezer ? 14 : soonDays
        let level: Status.Level = left < 0 ? .past : (left <= soon ? .soon : .fresh)
        return Status(level: level, daysLeft: left, due: due, storage: storage, custom: custom)
    }
}

extension HouseholdList.OnHandItem {
    /// Where it's kept: what the shopper picked, or a guess.
    var storagePlace: ShelfLife.Storage {
        ShelfLife.Storage(rawValue: storage) ?? ShelfLife.guessStorage(text: text, kind: kind)
    }

    /// The typical days for this food where it's kept, from the guide, or nil if we don't know it.
    var guideDays: Int? { ShelfLife.guide(for: text)?.days(storagePlace) }

    /// The shopper's own days, else the guide's.
    var shelfDays: Int? { keepDays > 0 ? keepDays : guideDays }

    /// How fresh it likely is, or nil when there's no guide (or no date yet).
    func freshness(now: Date = Date()) -> ShelfLife.Status? {
        guard let days = shelfDays, let added = createdAt else { return nil }
        return ShelfLife.status(added: added, days: days, storage: storagePlace, custom: keepDays > 0, now: now)
    }

    /// Marked with the flame, or close to its typical date. Plans treat both as "use these first".
    var needsUsing: Bool { useSoon || (freshness()?.needsUsingSoon ?? false) }
}
