import Foundation
import UserNotifications

/// An optional morning-style reminder about on-hand food near its typical date ("Use soon:
/// spinach, bread"). Scheduled on the phone itself for the next week, so there's no server and
/// no cost. Rescheduled whenever the on-hand list changes. Frozen food never triggers it.
enum FreshnessReminders {
    /// The hour to remind at (Settings > Notifications), or -1 when off. Shared with Preferences.
    static let hourKey = "freshnessReminderHour"
    private static let idPrefix = "freshness-"
    /// How many days ahead to schedule. The list changes often, and each change reschedules.
    private static let daysAhead = 7

    static var hour: Int { UserDefaults.standard.object(forKey: hourKey) as? Int ?? -1 }

    /// Replaces this week's reminders with ones for the current list.
    static func reschedule(_ items: [HouseholdList.OnHandItem], now: Date = Date()) {
        let hour = hour
        // Work out what to say on the main actor, then hand plain values to the notification center.
        var plans: [(id: String, date: DateComponents, body: String)] = []
        if hour >= 0 {
            let calendar = Calendar.current
            let today = calendar.startOfDay(for: now)
            for offset in 0..<daysAhead {
                guard let day = calendar.date(byAdding: .day, value: offset, to: today),
                      let fire = calendar.date(bySettingHour: hour, minute: 0, second: 0, of: day),
                      fire > now else { continue }
                // Remind on the day before an item's date and on the day itself.
                let due = items.compactMap { item -> (String, Int)? in
                    guard let s = item.freshness(now: fire), s.storage != .freezer, (0...1).contains(s.daysLeft) else { return nil }
                    return (item.text, s.daysLeft)
                }
                .sorted { ($0.1, $0.0.lowercased()) < ($1.1, $1.0.lowercased()) }
                guard !due.isEmpty else { continue }
                let names = due.prefix(6).map { "\($0.0) (\($0.1 == 0 ? "today" : "tomorrow"))" }
                var body = ListFormatter.localizedString(byJoining: Array(names))
                if due.count > 6 { body += " and \(due.count - 6) more" }
                body += due.count == 1 ? " is near its typical date." : " are near their typical dates."
                let parts = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: fire)
                plans.append((idPrefix + "\(parts.year ?? 0)-\(parts.month ?? 0)-\(parts.day ?? 0)", parts, body))
            }
        }
        let scheduled = plans
        Task {
            let center = UNUserNotificationCenter.current()
            let pending = await center.pendingNotificationRequests().map(\.identifier).filter { $0.hasPrefix(idPrefix) }
            center.removePendingNotificationRequests(withIdentifiers: pending)
            guard !scheduled.isEmpty, await PushNotifications.isAllowed() else { return }
            for plan in scheduled {
                let content = UNMutableNotificationContent()
                content.title = "Use soon"
                content.body = plan.body
                content.sound = .default
                let trigger = UNCalendarNotificationTrigger(dateMatching: plan.date, repeats: false)
                try? await center.add(UNNotificationRequest(identifier: plan.id, content: content, trigger: trigger))
            }
        }
    }
}
