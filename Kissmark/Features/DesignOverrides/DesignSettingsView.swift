import SwiftUI

/// Settings › 타이포그래피. Edits the text size, English font and `DesignOverrides`
/// (all but the element colors, which live in 테마); every change applies to the
/// open Document immediately (the English font on next launch).
struct DesignSettingsView: View {
    @AppStorage(DesignOverrides.storageKey) private var designJSON = ""
    @AppStorage(KissmarkTextSize.storageKey) private var textSizeID = KissmarkTextSize.medium.rawValue
    @AppStorage(KissmarkTextAlignment.storageKey) private var textAlignID = KissmarkTextAlignment.start.rawValue
    @AppStorage(KissmarkEnglishFont.storageKey) private var englishFontID = KissmarkEnglishFont.system.rawValue
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expandedElements: Set<DesignOverrides.ElementKey> = []

    private var overrides: DesignOverrides { DesignOverrides.decode(designJSON) }

    private func update(_ change: (inout DesignOverrides) -> Void) {
        var next = overrides
        change(&next)
        designJSON = next.encoded()
    }

    var body: some View {
        Form {
            Section {
                Picker("글자 크기", selection: $textSizeID) {
                    ForEach(KissmarkTextSize.allCases) { size in
                        Text(size.displayName).tag(size.rawValue)
                    }
                }
                .accessibilityIdentifier("settings-text-size-picker")
                Picker("정렬", selection: $textAlignID) {
                    ForEach(KissmarkTextAlignment.allCases) { alignment in
                        Text(alignment.displayName).tag(alignment.rawValue)
                    }
                }
                .accessibilityIdentifier("settings-design-alignment")
            } header: {
                KissmarkSettingsSectionHeader(title: "본문")
            } footer: {
                Text("글자 크기는 읽기와 편집 모두에 적용됩니다. 정렬은 문서 전체에 적용되고, 어절 단위로 줄이 바뀝니다.")
            }
            .kissmarkSettingsRowInsets()

            Section {
                Picker("영문 글꼴", selection: $englishFontID) {
                    ForEach(KissmarkEnglishFont.allCases) { font in
                        Text(font.displayName).tag(font.rawValue)
                    }
                }
                .accessibilityIdentifier("settings-english-font")
                if KissmarkLocalization.languageCode == "en", KissmarkEnglishFont.active == .inter,
                   !KissmarkType.interAvailable {
                    Text("Inter 글꼴을 불러오지 못해 OS 기본 글꼴을 사용합니다.")
                        .font(KissmarkType.caption)
                        .foregroundStyle(.secondary)
                }
            } header: {
                KissmarkSettingsSectionHeader(title: "글꼴")
            } footer: {
                Text("한글은 Pretendard로 표시되고, 코드 글꼴은 아래 코드에서 고릅니다. 영문 글꼴 선택은 앱을 다시 열면 적용됩니다.")
            }
            .kissmarkSettingsRowInsets()

            Section {
                ForEach(DesignOverrides.SpacingField.body) { field in DesignSpacingRow(field: field) }
                Button("간격 기본값으로") {
                    withAnimation(KissmarkMotion.spring(reduceMotion: reduceMotion)) {
                        update { o in DesignOverrides.SpacingField.body.forEach { $0.clear(in: &o.spacing) } }
                    }
                }
                .accessibilityIdentifier("settings-design-spacing-reset")
                .disabled(DesignOverrides.SpacingField.body.allSatisfy { $0.value(in: overrides.spacing) == nil })
            } header: {
                KissmarkSettingsSectionHeader(title: "간격")
            } footer: {
                Text("바를 움직여 일정한 단위로 조절합니다. 다섯 표시는 참고 체크포인트이며 그 사이 값도 선택할 수 있습니다. 행간은 배수, 장폭은 ch, 나머지는 em입니다.")
            }
            .kissmarkSettingsRowInsets()

            CodeSettingsSection()

            Section {
                ForEach(DesignOverrides.ElementKey.allCases.filter { $0.supportsSize || $0.supportsWeight }) { key in
                    // macOS 26의 grouped Form에서는 기본 라벨을 눌러도 펼쳐지지 않고 끝의 꺽쇠만 반응한다.
                    // 라벨이 행 너비를 채우고 누르면 펼치거나 접게 해서 행 어디를 눌러도 같게 동작한다.
                    DisclosureGroup(isExpanded: expansionBinding(key)) {
                        elementControls(key)
                    } label: {
                        HStack {
                            Text(key.displayName)
                            Spacer(minLength: 0)
                        }
                        .contentShape(Rectangle())
                        .onTapGesture { expansionBinding(key).wrappedValue.toggle() }
                    }
                }
            } header: {
                KissmarkSettingsSectionHeader(title: "요소")
            } footer: {
                Text("요소의 크기와 굵기는 타이포그래피에 저장됩니다. 요소 색은 테마에서 라이트와 다크에 따로 저장합니다.")
            }
            .kissmarkSettingsRowInsets()

            Section {
                Button("모두 초기화", role: .destructive) {
                    withAnimation(KissmarkMotion.spring(reduceMotion: reduceMotion)) {
                        update { $0 = $0.keepingOnlyElementColors() }
                    }
                }
                .accessibilityIdentifier("settings-design-reset-all")
                .disabled(overrides.keepingOnlyElementColors() == overrides)
            } footer: {
                Text("테마에서 고른 요소 색은 유지합니다.")
            }
        }
        .formStyle(.grouped)
        .kissmarkSettingsNavigationTitle("타이포그래피")
    }

    /// Element accordions open and close with the shared spring.
    private func expansionBinding(_ key: DesignOverrides.ElementKey) -> Binding<Bool> {
        Binding(
            get: { expandedElements.contains(key) },
            set: { isExpanded in
                withAnimation(KissmarkMotion.spring(reduceMotion: reduceMotion)) {
                    if isExpanded {
                        expandedElements.insert(key)
                    } else {
                        expandedElements.remove(key)
                    }
                }
            }
        )
    }

    /// Slider plus its value ("자동" while the model holds `nil`), for the per-element
    /// 크기 row.
    @ViewBuilder
    private func valueSlider(
        _ title: LocalizedStringKey,
        id: String,
        value: Double?,
        fallback: Double,
        range: ClosedRange<Double>,
        step: Double,
        display: @escaping (Double) -> String,
        set: @escaping (Double) -> Void
    ) -> some View {
        LabeledContent(title) {
            HStack {
                Slider(
                    value: Binding(get: { value ?? fallback }, set: set),
                    in: range,
                    step: step
                )
                .accessibilityIdentifier(id)
                // The number rolls as it changes; "자동" and a number crossfade.
                ZStack(alignment: .trailing) {
                    if let value {
                        Text(display(value))
                            .contentTransition(reduceMotion ? .opacity : .numericText(value: value))
                            .transition(.opacity)
                    } else {
                        Text("자동")
                            .transition(.opacity)
                    }
                }
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .animation(KissmarkMotion.snappy(reduceMotion: reduceMotion), value: value)
            }
        }
    }

    @ViewBuilder
    private func elementControls(_ key: DesignOverrides.ElementKey) -> some View {
        let element = overrides[element: key]
        if key.supportsSize {
            valueSlider(
                "크기",
                id: "settings-design-\(key.cssName)-size",
                value: element.sizeScale,
                fallback: DesignOverrides.displayDefaultSizeScale,
                range: DesignOverrides.sizeScaleRange,
                step: DesignOverrides.sizeScaleStep,
                display: { "×\($0.formatted(.number.precision(.fractionLength(0...2))))" },
                set: { newValue in update { $0[element: key].sizeScale = newValue } }
            )
        }
        if key.supportsWeight {
            Picker(
                "굵기",
                selection: Binding(
                    get: { element.weight.flatMap { DesignOverrides.weights.contains($0) ? $0 : nil } ?? 0 },
                    set: { w in update { $0[element: key].weight = w == 0 ? nil : w } }
                )
            ) {
                Text("자동").tag(0)
                ForEach(DesignOverrides.weights, id: \.self) { Text(String($0)).tag($0) }
            }
            .accessibilityIdentifier("settings-design-\(key.cssName)-weight")
        }
        Button("기본값으로") {
            withAnimation(KissmarkMotion.spring(reduceMotion: reduceMotion)) {
                update {
                    var next = $0[element: key]
                    next.sizeScale = nil
                    next.weight = nil
                    $0[element: key] = next
                }
            }
        }
        .accessibilityIdentifier("settings-design-\(key.cssName)-reset")
        .disabled(element.sizeScale == nil && element.weight == nil)
    }
}
/// One compact spacing row: name left, actual value right, then a full-width
/// numeric slider with its five checkpoint names. Used by the 간격 and 코드 sections.
struct DesignSpacingRow: View {
    let field: DesignOverrides.SpacingField
    @AppStorage(DesignOverrides.storageKey) private var designJSON = ""

    private var overrides: DesignOverrides { DesignOverrides.decode(designJSON) }

    var body: some View {
        let value = field.effectiveValue(in: overrides.spacing)
        let checkpoints = field.checkpoints
        let title = String.kissmarkLocalized(field.title)
        VStack(alignment: .leading, spacing: KissmarkMetrics.settingsSliderRowGap) {
            HStack {
                Text(title)
                Spacer()
                Text(field.display(value))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("\(accessibilityID)-value")
            }
            SettingsSpacingSlider(
                value: Binding(
                    get: { field.effectiveValue(in: overrides.spacing) },
                    set: { next in
                        // Merge into what is stored now, not into this view's copy: the
                        // slider can call a setter made on an earlier render, and that
                        // copy wrote the overrides back without the rows changed since.
                        // (Both scenes use KissmarkDefaults.app as their AppStorage store.)
                        var updated = KissmarkDefaults.app.string(forKey: DesignOverrides.storageKey)
                            .map(DesignOverrides.decode) ?? overrides
                        field.set(value: next, in: &updated.spacing)
                        designJSON = updated.encoded()
                    }
                ),
                step: field.step,
                checkpoints: checkpoints,
                label: title
            )
            .frame(maxWidth: .infinity)
            .accessibilityIdentifier(accessibilityID)
            .accessibilityLabel(title)
            .accessibilityValue(field.display(value))
            GeometryReader { geometry in
                let inset = KissmarkMetrics.settingsSliderTrackInset
                let width = max(0, geometry.size.width - inset * 2)
                let labelWidth = min(KissmarkMetrics.settingsSliderLegendLabelWidth, geometry.size.width / 10)
                ForEach(checkpoints.indices, id: \.self) { index in
                    let x = inset + width * CGFloat(Double(index) / 4)
                    Text(String.kissmarkLocalized(DesignOverrides.SpacingField.checkpointNames[index]))
                        .font(KissmarkType.font(.caption2))
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(width: labelWidth)
                        .position(
                            x: min(max(x, labelWidth / 2), geometry.size.width - labelWidth / 2),
                            y: geometry.size.height / 2 - KissmarkMetrics.settingsSliderLegendLift
                        )
                }
            }
            .frame(height: KissmarkMetrics.settingsSliderLegendHeight)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var accessibilityID: String {
        switch field {
        case .lineHeight: "settings-design-line-height"
        case .letterSpacing: "settings-design-letter-spacing"
        case .codeLetterSpacing: "settings-design-code-letter-spacing"
        case .measure: "settings-design-measure"
        case .paragraphSpacing: "settings-design-paragraph-spacing"
        case .indent: "settings-design-indent"
        case .codeLineHeight: "settings-design-code-line-height"
        case .codeMeasure: "settings-design-code-measure"
        }
    }
}

extension Color {
    init?(kissmarkHex hex: String?) {
        guard let hex, DesignOverrides.isHexColor(hex), let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        self.init(
            .sRGB,
            red: Double((value >> 16) & 0xFF) / 255,
            green: Double((value >> 8) & 0xFF) / 255,
            blue: Double(value & 0xFF) / 255
        )
    }

    var kissmarkHex: String {
        let resolved = resolve(in: EnvironmentValues())
        func byte(_ c: Float) -> Int { Int((min(max(c, 0), 1) * 255).rounded()) }
        return String(format: "#%02X%02X%02X", byte(resolved.red), byte(resolved.green), byte(resolved.blue))
    }
}
