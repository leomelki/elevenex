export function taskProcessEnvironment(
  taskEnvironment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  // Forward development toolchain configuration deliberately. The backend's
  // API/provider credentials and Node/Electron injection flags stay private.
  const env: NodeJS.ProcessEnv = {};
  const names =
    /^(?:PATH|PATHEXT|HOME|SHELL|USER|LOGNAME|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMP|TEMP|TMPDIR|SYSTEMROOT|WINDIR|COMSPEC|USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|HOMEDRIVE|HOMEPATH|DISPLAY|XAUTHORITY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XDG_[A-Z_]+|JAVA_HOME|ANDROID_HOME|ANDROID_SDK_ROOT|ANDROID_AVD_HOME|PNPM_HOME|CARGO_HOME|RUSTUP_HOME|GOPATH|NVM_BIN|VOLTA_HOME|SDKROOT|DEVELOPER_DIR)$/i;
  for (const [name, value] of Object.entries(process.env))
    if (names.test(name)) env[name] = value;
  const toolchain =
    /^(?:PATH|JAVA_HOME|ANDROID_HOME|ANDROID_SDK_ROOT|ANDROID_AVD_HOME|PNPM_HOME|CARGO_HOME|RUSTUP_HOME|GOPATH|NVM_BIN|VOLTA_HOME|SDKROOT|DEVELOPER_DIR)$/i;
  for (const [name, value] of Object.entries(taskEnvironment))
    if (toolchain.test(name)) env[name] = value;
  return env;
}
