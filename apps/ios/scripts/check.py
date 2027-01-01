"""Offline package checks for hosts without Xcode. Requires only Python 3.10+."""

import json
import plistlib
import re
import struct
import xml.etree.ElementTree as ET
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROJECT = ROOT / "Elevenex.xcodeproj"
APP = ROOT / "Elevenex"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def project_plist():
    """Read the dictionaries, arrays and strings in Xcode's OpenStep plist syntax."""
    text = (PROJECT / "project.pbxproj").read_text(encoding="utf-8")
    token = re.compile(r'\s+|//[^\n]*|/\*.*?\*/|"(?:\\.|[^"\\])*"|[a-zA-Z0-9_./]+|[{}()=;,]', re.S)
    tokens = []
    pos = 0
    while pos < len(text):
        found = token.match(text, pos)
        require(found, f"Unknown project syntax at {text[pos:pos + 40]!r}")
        word = found.group()
        pos = found.end()
        if not word.isspace() and not word.startswith(("/*", "//")):
            tokens.append(word)
    tokens.reverse()

    def pop(expected=None):
        require(tokens, "Unexpected end of project")
        word = tokens.pop()
        require(expected is None or expected == word, f"Expected {expected!r}, found {word!r}")
        return word

    def value():
        word = pop()
        if word == "{":
            result = {}
            while tokens and tokens[-1] != "}":
                key = value()
                require(key not in result, f"Duplicate project key {key}")
                pop("=")
                result[key] = value()
                pop(";")
            pop("}")
            return result
        if word == "(":
            result = []
            while tokens and tokens[-1] != ")":
                result.append(value())
                if tokens and tokens[-1] == ")":
                    break
                pop(",")
            pop(")")
            return result
        require(word not in "};),=", f"Unexpected project token {word!r}")
        return json.loads(word) if word.startswith('"') else word

    result = value()
    require(not tokens, "Trailing project data")
    return result


def check_graph():
    data = project_plist()
    objects = data["objects"]
    seen = set()

    def get(ref, kind):
        seen.add(ref)
        require(ref in objects and objects[ref]["isa"] == kind, f"Expected {kind} at {ref}")
        return objects[ref]

    root = get(data["rootObject"], "PBXProject")
    files = {}

    def visit(ref, parent):
        require(ref not in seen, f"Duplicate reference or group cycle at {ref}")
        if objects[ref]["isa"] == "PBXGroup":
            group = get(ref, "PBXGroup")
            for child in group["children"]:
                visit(child, parent / group.get("path", ""))
        else:
            item = get(ref, "PBXFileReference")
            if item["sourceTree"] == "<group>":
                path = parent / item["path"]
                require(path.resolve().is_relative_to(ROOT) and path.exists(), f"Missing or external file {path}")
                files[ref] = path
            elif item["sourceTree"] == "SDKROOT":
                require(re.fullmatch(r"System/Library/Frameworks/\w+\.framework", item["path"]),
                        f"Non-system framework {item['path']}")
            else:
                require(item["sourceTree"] == "BUILT_PRODUCTS_DIR", f"Unexpected source tree {item}")

    visit(root["mainGroup"], ROOT)

    def settings(owner):
        configs = get(owner["buildConfigurationList"], "XCConfigurationList")
        rows = [get(key, "XCBuildConfiguration") for key in configs["buildConfigurations"]]
        result = {row["name"]: row["buildSettings"] for row in rows}
        require(len(rows) == 2 and result.keys() == {"Debug", "Release"}, "Expected Debug and Release")
        return result

    targets = {get(ref, "PBXNativeTarget")["name"]: ref for ref in root["targets"]}
    require(targets.keys() == {"Elevenex", "ElevenexTests"}, "Unexpected set of targets")
    shared = settings(root)
    scheme = ET.parse(PROJECT / "xcshareddata/xcschemes/Elevenex.xcscheme")
    for name, folder, product, kind in [
        ("Elevenex", APP, "Elevenex.app", "application"),
        ("ElevenexTests", ROOT / "Tests", "ElevenexTests.xctest", "bundle.unit-test")
    ]:
        target = objects[targets[name]]
        require(target["productType"] == "com.apple.product-type." + kind, f"Wrong target type for {name}")
        require(get(target["productReference"], "PBXFileReference")["path"] == product, f"Wrong product for {name}")
        for config, overrides in settings(target).items():
            options = shared[config] | overrides
            require(options["IPHONEOS_DEPLOYMENT_TARGET"] == "18.4", "Unexpected deployment target")
            require(options["SUPPORTED_PLATFORMS"].split() == ["iphoneos", "iphonesimulator"], "Device or simulator missing")
            require(options["SWIFT_INCLUDE_PATHS"] == "$(SRCROOT)/Elevenex/CMobile", "Missing C module")
            if folder == APP:
                require(options["MOBILE_TARGET[sdk=iphoneos*]"] == "aarch64-apple-ios", "Wrong device library")
                for arch, triple in (("arm64", "aarch64-apple-ios-sim"), ("x86_64", "x86_64-apple-ios")):
                    require(options[f"MOBILE_TARGET[sdk=iphonesimulator*][arch={arch}]"] == triple,
                            f"Wrong simulator library for {arch}")
                library = "$(SRCROOT)/../engine/target/$(MOBILE_TARGET)/release/libelevenex_mobile.a"
                require(options["OTHER_LDFLAGS"].count(library) == 1, "Missing Rust static archive")
                require(options["PRODUCT_BUNDLE_IDENTIFIER"] == "app.elevenex.phone", "Wrong bundle identifier")
                require(options["ASSETCATALOG_COMPILER_APPICON_NAME"] == "AppIcon", "Missing app icon")
                require(ROOT / options["INFOPLIST_FILE"] == APP / "Info.plist", "Wrong Info.plist")
            else:
                require(options["TEST_HOST"] == "$(BUILT_PRODUCTS_DIR)/Elevenex.app/Elevenex", "Wrong XCTest host")
                require(options["BUNDLE_LOADER"] == "$(TEST_HOST)", "Wrong XCTest bundle loader")
        for phase in ["Sources", "Resources", "Frameworks"]:
            isa = f"PBX{phase}BuildPhase"
            keys = [key for key in target["buildPhases"] if objects[key]["isa"] == isa]
            require(len(keys) == 1, f"Missing or duplicate {name} {phase}")
            entries = get(keys[0], isa)["files"]
            refs = [get(key, "PBXBuildFile")["fileRef"] for key in entries]
            require(len(set(refs)) == len(refs), f"Duplicate build inputs in {name}")
            if phase == "Frameworks":
                for ref in refs:
                    require(get(ref, "PBXFileReference")["sourceTree"] == "SDKROOT", "External linkage")
                continue
            actual = {files[ref] for ref in refs}
            if phase == "Sources":
                expected = set(folder.rglob("*.swift"))
            elif folder == APP:
                expected = {APP / "Assets.xcassets", APP / "PrivacyInfo.xcprivacy", *(APP / "Fonts").glob("*.*")}
            else:
                expected = set()
            require(expected == actual, f"{name} {phase} mismatch: {expected ^ actual}")
        for buildable in scheme.findall(f".//BuildableReference[@BlueprintName='{name}']"):
            require(buildable.get("BlueprintIdentifier") == targets[name] and buildable.get("BuildableName") == product
                    and buildable.get("ReferencedContainer") == "container:Elevenex.xcodeproj", "Broken scheme reference")
    for item in ["CMobile/elevenex_mobile.h", "CMobile/module.modulemap"]:
        require(APP / item in files.values(), f"Missing {item}")
    dependency, = objects[targets["ElevenexTests"]]["dependencies"]
    edge = get(dependency, "PBXTargetDependency")
    proxy = get(edge["targetProxy"], "PBXContainerItemProxy")
    require(edge["target"] == proxy["remoteGlobalIDString"] == targets["Elevenex"], "Wrong test dependency")
    require(proxy["containerPortal"] == data["rootObject"], "Test dependency leaves project")
    require(seen == objects.keys(), f"Unreachable project objects: {objects.keys() - seen}")
    test = scheme.find("./TestAction/Testables/TestableReference[@skipped='NO']/BuildableReference")
    require(test is not None and test.get("BlueprintName") == "ElevenexTests", "Tests disabled in scheme")
    run = scheme.find("./LaunchAction/BuildableProductRunnable/BuildableReference")
    require(run is not None and run.get("BlueprintName") == "Elevenex", "Wrong scheme launch target")
    require(scheme.find("./ArchiveAction[@buildConfiguration='Release']") is not None, "Missing release archive")
    archive = scheme.findall(".//BuildActionEntry[@buildForArchiving='YES']/BuildableReference")
    require([entry.get("BlueprintName") for entry in archive] == ["Elevenex"], "Wrong archive membership")
    print(f"Project and shared scheme OK ({len(objects)} objects, {len(targets)} targets, {len(files)} local inputs)")


def check_resources():
    info = plistlib.loads((APP / "Info.plist").read_bytes())
    require(info["CFBundleDisplayName"] == "Elevenex", "Wrong display name")
    require(info["CFBundleIdentifier"] == "$(PRODUCT_BUNDLE_IDENTIFIER)", "Bundle ID must come from the target")
    require(info["NSFaceIDUsageDescription"] and "NSLocalNetworkUsageDescription" not in info,
            "Expected device lock and no LAN discovery")
    require(info["NSAppTransportSecurity"] == {
        "NSExceptionDomains": {"127.0.0.1": {"NSExceptionAllowsInsecureHTTPLoads": True}}
    }, "Only the in-process loopback gateway may use HTTP")
    require(set(info["UIAppFonts"]) == {p.name for p in (APP / "Fonts").glob("*.ttf")}, "Font registration mismatch")
    privacy = plistlib.loads((APP / "PrivacyInfo.xcprivacy").read_bytes())
    require(privacy["NSPrivacyTracking"] is False and not privacy["NSPrivacyTrackingDomains"], "Unexpected tracking")
    require(privacy["NSPrivacyCollectedDataTypes"] == privacy["NSPrivacyAccessedAPITypes"] == [],
            "Review changes to the native privacy model")
    catalog = APP / "Assets.xcassets"
    for manifest in catalog.rglob("Contents.json"):
        asset = json.loads(manifest.read_text(encoding="utf-8"))
        for image in asset.get("images", []):
            require((manifest.parent / image["filename"]).is_file(), f"Missing asset in {manifest}")
    for provider in ["Google", "GitHub"]:
        folder = catalog / f"{provider}.imageset"
        asset = json.loads((folder / "Contents.json").read_text(encoding="utf-8"))
        require(asset["properties"]["template-rendering-intent"] == "original", f"Tinted {provider} branding")
        for theme in ["light", "dark"]:
            appearance = [] if theme == "light" else [{"appearance": "luminosity", "value": "dark"}]
            image, = [item for item in asset["images"] if item.get("appearances", []) == appearance]
            path = folder / image["filename"]
            require(path.stem == f"{provider.lower()}-{theme}", f"Wrong {provider} variant for {theme}")
            if provider == "Google":
                require(struct.unpack(">II", path.read_bytes()[16:24]) == (720, 160), "Unexpected Google button size")
            else:
                mark = ET.parse(path).find(".//{http://www.w3.org/2000/svg}path")
                require(mark is not None and mark.get("fill") == ("black" if theme == "light" else "white"),
                        f"Unexpected GitHub mark for {theme}")
    icon_dir = catalog / "AppIcon.appiconset"
    icon, = json.loads((icon_dir / "Contents.json").read_text(encoding="utf-8"))["images"]
    require(icon["size"] == "1024x1024" and icon["platform"] == "ios", "Invalid icon slot")
    data = (icon_dir / icon["filename"]).read_bytes()
    require(data[:8] == b"\x89PNG\r\n\x1a\n", "Invalid icon format")
    require(struct.unpack(">IIBB", data[16:26]) == (1024, 1024, 8, 2), "Expected an opaque 1024px RGB icon")
    start = 8
    while start < len(data):
        size, tag = struct.unpack_from(">I4s", data, start)
        end = start + 8 + size
        require(tag != b"tRNS", "Icon contains transparency")
        require(zlib.crc32(data[start+4:end]) == struct.unpack_from(">I", data, end)[0], "Corrupt icon chunk")
        start = end + 4
    require(tag == b"IEND" and start == len(data), "Incomplete icon")
    print("Info.plist, privacy manifest, font registration and opaque iOS icon OK")


if __name__ == "__main__":
    check_graph()
    check_resources()
