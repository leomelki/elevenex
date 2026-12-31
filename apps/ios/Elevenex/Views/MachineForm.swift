import SwiftUI

struct MachineForm: View {
    enum Field { case address, name }

    @ObservedObject var model: PhoneModel
    let editing: Machine?
    var onSaved: () -> Void
    @State private var address = ""
    @State private var name: String
    @State private var problem: String?
    @FocusState private var focused: Field?
    @AccessibilityFocusState private var focusError: Bool

    init(model: PhoneModel, editing: Machine? = nil, onSaved: @escaping () -> Void = {}) {
        self.model = model
        self.editing = editing
        self.onSaved = onSaved
        _name = State(initialValue: editing?.name ?? "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: 8) {
                Text(editing == nil ? "Connect a machine" : "Rename machine").displayHeading()
                if let editing {
                    Text(editing.origin.address).font(Theme.address).foregroundStyle(Theme.muted)
                } else {
                    Text("Use the HTTPS address shown by Elevenex on a computer you trust.")
                        .font(Theme.body).foregroundStyle(Theme.muted)
                }
            }

            VStack(spacing: 16) {
                VStack(alignment: .leading, spacing: 12) {
                    if editing == nil {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Machine address").font(Theme.label).accessibilityHidden(true)
                            TextField("https://studio.example.com", text: $address)
                                .accessibilityLabel("Machine address")
                                .accessibilityIdentifier("machine.address")
                                .keyboardType(.URL).textContentType(.URL)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                                .focused($focused, equals: .address).submitLabel(.go)
                                .onSubmit(submit)
                                .onChange(of: address) { problem = nil }
                                .frame(minHeight: 44)
                        }
                        Rectangle().fill(Theme.line).frame(height: 1)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Name on this device (optional)").font(Theme.label).accessibilityHidden(true)
                        TextField("Studio Mac", text: $name)
                            .accessibilityLabel("Name on this device, optional")
                            .accessibilityIdentifier("machine.name")
                            .autocorrectionDisabled().focused($focused, equals: .name)
                            .submitLabel(editing == nil ? .go : .done)
                            .onSubmit(submit)
                            .onChange(of: name) { problem = nil }
                            .frame(minHeight: 44)
                    }
                }
                .font(Theme.body)
                .padding(16).raisedSurface().privacySensitive()
                .overlay {
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(focused == nil ? Theme.line : Theme.accent, lineWidth: focused == nil ? 1 : 2)
                        .allowsHitTesting(false)
                }

                if let problem {
                    Label(problem, systemImage: "exclamationmark.circle")
                        .font(Theme.note).foregroundStyle(Theme.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityFocused($focusError)
                }
                Button(editing == nil ? "Save and connect" : "Save name", action: submit)
                    .accessibilityIdentifier("machine.save")
                    .buttonStyle(MainAction())
                    .disabled(editing == nil && address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }

            if editing == nil {
                InfoLine(
                    icon: "number", title: "Pair on the next screen",
                    detail: "Enter the 8-digit code, then confirm the request on your computer."
                )
                InfoLine(
                    icon: "desktopcomputer", title: "Switch machines",
                    detail: "Tap the machine on Desk or swipe down with two fingers."
                )
            }
        }
        .foregroundStyle(Theme.ink)
    }

    private func submit() {
        do {
            try model.save(address: address, name: name, editing: editing)
            focused = nil
            onSaved()
        } catch {
            // Never display raw platform errors, pasted addresses or local paths.
            problem =
                (error as? MachineOrigin.Invalid)?.errorDescription
                ?? (error as? MachineDirectory.Invalid)?.errorDescription
                ?? "Couldn’t save this machine. Try again."
            focused = nil
            focusError = true
        }
    }
}
