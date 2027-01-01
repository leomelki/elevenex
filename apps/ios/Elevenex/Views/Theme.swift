import SwiftUI

/// Native equivalents of the surface, text and motion tokens in the supplied
/// theme. System controls inherit Dynamic Type, tint and appearance changes.
enum Theme {
    static let surface = Color("Surface")
    static let raised = adaptive(0xffffff, 0x171d25)
    static let sunken = adaptive(0xeef1f5, 0x0c1116)
    static let line = adaptive(0xdce2e8, 0x222a34)
    static let ink = adaptive(0x0e1621, 0xe6ebf1)
    static let muted = adaptive(0x556271, 0x93a0ae)
    static let accent = adaptive(0x08716a, 0x3fd2c3)
    static let accentSoft = adaptive(0xdcf3f0, 0x0e3532)
    static let onAccent = adaptive(0xffffff, 0x04201d)
    static let attention = adaptive(0x9a5200, 0xf2b34a)
    static let danger = adaptive(0xc0283a, 0xff8088)
    static let providerFill = adaptive(0xffffff, 0x131314)
    static let providerBorder = adaptive(0x747775, 0x8e918f)

    static let display = Font.custom("InstrumentSans-SemiBold", size: 28, relativeTo: .title)
    static let title = Font.custom("InstrumentSans-SemiBold", size: 17, relativeTo: .headline)
    static let body = Font.custom("InstrumentSans-Regular", size: 16, relativeTo: .body)
    static let note = Font.custom("InstrumentSans-Regular", size: 14, relativeTo: .subheadline)
    static let label = Font.custom("InstrumentSans-SemiBold", size: 14, relativeTo: .subheadline)
    static let code = Font.custom("GeistMono-Regular", size: 19, relativeTo: .title3)
    static let enter = Animation.timingCurve(0.16, 1, 0.3, 1, duration: 0.28)
    static let leave = Animation.timingCurve(0.4, 0, 1, 1, duration: 0.2)

    private static func adaptive(_ light: Int, _ dark: Int) -> Color {
        Color(
            uiColor: UIColor { traits in
                let rgb = traits.userInterfaceStyle == .dark ? dark : light
                return UIColor(
                    red: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                    blue: CGFloat(rgb & 255) / 255, alpha: 1
                )
            })
    }
}

struct Brand: View {
    var body: some View {
        HStack(spacing: 8) {
            Image("Mark")
                .resizable().scaledToFit().frame(width: 32, height: 24)
                .foregroundStyle(Theme.accent).accessibilityHidden(true)
            Text("Elevenex").font(Theme.title).foregroundStyle(Theme.ink)
        }
    }
}

struct MainAction: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Theme.title)
            .foregroundStyle(Theme.onAccent)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16).padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(Theme.accent, in: Capsule())
            .opacity(enabled ? (configuration.isPressed ? 0.85 : 1) : 0.45)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1)
            .animation(
                reduceMotion
                    ? nil
                    : (configuration.isPressed ? .easeOut(duration: 0.08) : .spring(duration: 0.34, bounce: 0.12)),
                value: configuration.isPressed
            )
    }
}

struct InfoLine: View {
    let icon: String
    let title: String
    let detail: String

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon)
                .font(.body).foregroundStyle(Theme.accent).frame(width: 24)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(Theme.title)
                Text(detail).font(Theme.note).foregroundStyle(Theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

extension View {
    func raisedSurface() -> some View {
        background {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(Theme.raised)
                .shadow(color: .black.opacity(0.06), radius: 3, y: 1)
        }
    }

    func displayHeading() -> some View {
        font(Theme.display).tracking(-0.55).accessibilityAddTraits(.isHeader)
    }
}
