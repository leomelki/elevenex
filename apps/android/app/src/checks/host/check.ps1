# Offline Windows x64 check. Build a host DLL only, outside all Android source sets.
param([Parameter(Mandatory)][string]$Layoutlib)
$ErrorActionPreference = 'Stop'
$layout = (Resolve-Path -LiteralPath $Layoutlib).Path
$bin = Join-Path $env:ANDROID_NDK_HOME 'toolchains/llvm/prebuilt/windows-x86_64/bin'
$jdk = Join-Path $env:JAVA_HOME 'bin'
Push-Location (Join-Path $PSScriptRoot '../../../..')
try {
    $out = 'artifacts/binding'
    New-Item -ItemType Directory -Force $out | Out-Null
    $flags = @('--target=x86_64-pc-windows-msvc', '-ffreestanding', '-fno-stack-protector',
        '-O2', '-Wall', '-Wextra', '-Werror', '-idirafter', "$bin/../sysroot/usr/include", '-c')
    & "$bin/clang.exe" @flags app/src/main/c/mobile_jni.c -o "$out/adapter.obj"
    if ($LASTEXITCODE) { throw 'JNI compilation failed' }
    & "$bin/clang.exe" @flags app/src/checks/c/mobile_fixture.c -o "$out/fixture.obj"
    if ($LASTEXITCODE) { throw 'Fixture compilation failed' }
    $exports = @('create', 'send', 'next', 'close') | ForEach-Object { "/export:Java_app_elevenex_phone_NativeMobile_$_" }
    & "$bin/ld.lld.exe" -flavor link /dll /noentry /nodefaultlib "/out:$out/elevenex_jni.dll" @exports "$out/adapter.obj" "$out/fixture.obj"
    if ($LASTEXITCODE) { throw 'JNI linking failed' }
    $classes = "$out;$layout/*"
    $sources = @('NativeMobile', 'LaunchRequest', 'ConnectProtocol', 'ConnectState', 'ConnectClient',
        'MachineOrigin', 'EncryptedVault', 'ExportEvent') | ForEach-Object { "app/src/main/java/app/elevenex/phone/$_.java" }
    & "$jdk/javac.exe" -encoding UTF-8 --release 17 -cp $classes -d $out @sources app/src/checks/host/BindingChecks.java
    if ($LASTEXITCODE) { throw 'Host checks failed to compile' }
    & "$jdk/java.exe" -Xcheck:jni "-Djava.library.path=$out" -cp $classes app.elevenex.phone.BindingChecks
    if ($LASTEXITCODE) { throw 'Host checks failed' }
} finally {
    Pop-Location
}
