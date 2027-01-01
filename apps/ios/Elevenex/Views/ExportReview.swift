import SwiftUI

struct ExportReview: View {
    let machine: String
    let proposal: ExportProposal
    let decide: (Bool) -> Void
    @State private var preparing = false
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Save to Files?").displayHeading()
                VStack(alignment: .leading, spacing: 16) {
                    field("Machine", machine)
                    field("Task", String(proposal.task))
                    switch proposal.source {
                    case .report(let id, let revision):
                        field("Report ID", id)
                        field("Revision", String(revision))
                    case .download(let origin):
                        field("Original site", origin ?? "Unknown")
                    }
                    field("Untrusted label", proposal.label)
                }
                .padding(16).raisedSurface()
                VStack(alignment: .leading, spacing: 12) {
                    field("Proposed file name", proposal.basename)
                    field("File type", proposal.mime)
                    field("Size", "\(proposal.total) \(proposal.total == 1 ? "byte" : "bytes")")
                }
                if case .download = proposal.source {
                    Text("Only save downloads from sites you trust. The label can be misleading.")
                        .font(Theme.note).foregroundStyle(Theme.attention)
                }
                VStack(spacing: 8) {
                    if preparing {
                        HStack(spacing: 12) {
                            if !reduced { ProgressView().accessibilityHidden(true) }
                            Text("Preparing copy…").font(Theme.title)
                        }
                        .frame(maxWidth: .infinity, minHeight: 48)
                    } else {
                        Button("Save") {
                            guard !preparing else { return }
                            preparing = true
                            decide(true)
                        }
                        .buttonStyle(MainAction())
                        .accessibilityHint("Choose a destination in Files.")
                        .accessibilityIdentifier("export.save")
                    }
                    Button("Cancel", role: .cancel) { decide(false) }
                        .keyboardShortcut(.cancelAction)
                        .font(Theme.title).frame(maxWidth: .infinity, minHeight: 48)
                        .accessibilityIdentifier("export.cancel")
                }
                .animation(reduced ? nil : Theme.enter, value: preparing)
            }
            .padding(24).frame(maxWidth: 520).frame(maxWidth: .infinity)
        }
        .background(Theme.surface.ignoresSafeArea())
        .privacySensitive()
        .foregroundStyle(Theme.ink)
        .tint(Theme.accent)
        .accessibilityAction(.escape) { decide(false) }
    }

    private func field(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: title).font(Theme.label).foregroundStyle(Theme.muted)
            Text(verbatim: value).font(Theme.body).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
