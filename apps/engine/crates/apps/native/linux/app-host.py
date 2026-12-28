"""Starts one app of a task on a display of its own, and shows that display.

Started by the engine once for each run; `src/wire.rs` is who talks to it. The
first line of the input says what to start. After it every line is an order, and
the end of the input means that everything has to stop. What the app prints goes to
our standard error. Python's own library is all this needs, so a machine without
a desktop needs only the programs named in `TOOLS`.
"""
import ctypes, json, math, os, select, shutil, signal, socket, struct, subprocess, sys, tempfile, time

TOOLS = '/usr/bin:/bin:/usr/local/bin'
KEY, STILL, MESSAGE = 1, 4, 128
UNAVAILABLE, ACCEPTED = 0, 1
LARGEST_STILL = 1568  # models see no more

# KeyboardEvent.code to the key codes of a private X display.
KEYS = {
    'Escape': 9, 'Minus': 20, 'Equal': 21, 'Backspace': 22, 'Tab': 23, 'BracketLeft': 34, 'BracketRight': 35, 'Enter': 36,
    'ControlLeft': 37, 'Semicolon': 47, 'Quote': 48, 'Backquote': 49, 'ShiftLeft': 50, 'Backslash': 51, 'Comma': 59, 'Period': 60,
    'Slash': 61, 'ShiftRight': 62, 'NumpadMultiply': 63, 'AltLeft': 64, 'Space': 65, 'CapsLock': 66, 'NumLock': 77, 'ScrollLock': 78,
    'Numpad7': 79, 'Numpad8': 80, 'Numpad9': 81, 'NumpadSubtract': 82, 'Numpad4': 83, 'Numpad5': 84, 'Numpad6': 85, 'NumpadAdd': 86,
    'Numpad1': 87, 'Numpad2': 88, 'Numpad3': 89, 'Numpad0': 90, 'NumpadDecimal': 91, 'IntlBackslash': 94, 'F11': 95, 'F12': 96,
    'NumpadEnter': 104, 'ControlRight': 105, 'NumpadDivide': 106, 'PrintScreen': 107, 'AltRight': 108, 'Home': 110, 'ArrowUp': 111,
    'PageUp': 112, 'ArrowLeft': 113, 'ArrowRight': 114, 'End': 115, 'ArrowDown': 116, 'PageDown': 117, 'Insert': 118, 'Delete': 119,
    'Pause': 127, 'MetaLeft': 133, 'MetaRight': 134, 'ContextMenu': 135,
}
for row, first in (('QWERTYUIOP', 24), ('ASDFGHJKL', 38), ('ZXCVBNM', 52)):
    KEYS.update({'Key' + letter: first + at for at, letter in enumerate(row)})
for number in range(1, 11):
    KEYS['Digit%d' % (number % 10)] = 9 + number
    KEYS['F%d' % number] = 66 + number


def keycode(event):
    # Shortcuts go by the letter on the key. The display has an American keyboard,
    # and whoever looks may have another one.
    letter = event.get('letter')
    if letter:
        return KEYS.get(('Digit' if letter.isdigit() else 'Key') + letter.upper())
    return KEYS.get(event['code'])


def send(size, middle, flag, data=b''):
    data = struct.pack('>IIB', size, middle, flag) + data
    while data:
        data = data[os.write(1, data):]

def tell(words):
    raw = words.encode()
    send(len(raw), 0, MESSAGE, raw)

def receipt(number, result):
    if number:
        send(0, number, result)


class Display:
    """Speaks X11 over its socket: input with XTEST, and a look at the windows."""

    def __init__(self, number, cookie, size):
        self.size = size
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(2)
        self.sock.connect('/tmp/.X11-unix/X%d' % number)
        auth = b'MIT-MAGIC-COOKIE-1'
        self.sock.sendall(struct.pack('<BBHHHHH', 108, 0, 11, 0, len(auth), len(cookie), 0)
                          + auth + bytes((-len(auth)) % 4) + cookie)
        header = self.read(8)
        setup = self.read(struct.unpack_from('<H', header, 6)[0] * 4)
        if header[0] != 1:
            raise RuntimeError('Private display authentication failed')
        vendor_size = struct.unpack_from('<H', setup, 16)[0]
        self.root = struct.unpack_from('<I', setup, 32 + ((vendor_size + 3) & ~3) + 8 * setup[21])[0]
        self.sock.sendall(struct.pack('<BBHH2x8s', 98, 0, 4, 5, b'XTEST'))
        extension = self.reply()
        if not extension[8]:
            raise RuntimeError('Xvfb must provide the XTEST extension')
        self.opcode = extension[9]
        self.sock.sendall(struct.pack('<BBHBxH', self.opcode, 0, 2, 2, 2))
        self.reply()
        self.keys = set()
        self.buttons = set()
        # Prefer the real XKB key for printable characters. Remapping an
        # XF86 multimedia key to a letter can still trigger the physical
        # browser/desktop action in applications that inspect the scan code.
        first, last = setup[26], setup[27]
        self.sock.sendall(struct.pack('<BBHBB2x', 101, 0, 2, first, last-first+1))
        mapping = self.reply()
        stride = mapping[1]
        if not stride or len(mapping) != 32 + 4*stride*(last-first+1):
            raise RuntimeError('Invalid private display keyboard mapping')
        self.printable = {}
        self.text_slots = []
        for code in range(first, last+1):
            symbols = struct.unpack_from('<'+'I'*stride, mapping, 32+4*stride*(code-first))
            if 10 <= code <= 65:
                for level, sym in enumerate(symbols[:2]):
                    if 32 <= sym <= 126:
                        self.printable.setdefault(sym, (code, level == 1))
            elif code > 135 and not any(symbols):
                self.text_slots.append(code)
        self.text_mapping = {}
        self.slot_use = {}
        self.next_slot = 0
        self.focus_on_click = False

    def read(self, size):
        result = bytearray()
        while len(result) < size:
            part = self.sock.recv(size - len(result))
            if not part:
                raise RuntimeError('Private display closed')
            result.extend(part)
        return result

    def reply(self):
        while True:
            packet = self.read(32)
            if packet[0] == 0:
                raise RuntimeError('Private display rejected input')
            if packet[0] == 1:
                length = struct.unpack_from('<I', packet, 4)[0] * 4
                if length > 1048576:
                    raise RuntimeError('Invalid private display reply')
                return packet + self.read(length)

    def fake(self, kind, detail=0, x=0, y=0):
        self.sock.sendall(struct.pack('<BBHBB2xII8xhh8x', self.opcode, 2, 9, kind, detail,
                                      0, self.root if kind == 6 else 0, x, y))

    def atom(self, name):
        raw = name.encode('ascii')
        field = raw + bytes((-len(raw)) % 4)
        self.sock.sendall(struct.pack('<BBHH2x', 16, 1, 2+len(field)//4, len(raw)) + field)
        return struct.unpack_from('<I', self.reply(), 8)[0]

    def property(self, window, prop):
        if not prop:
            return []
        self.sock.sendall(struct.pack('<BBHIIIII', 20, 0, 6, window, prop, 0, 0, 32))
        result = self.reply()
        if result[1] != 32:
            return []
        return [field[0] for field in struct.iter_unpack('<I', result[32:])]

    def place_window(self, window, width, height, border, fit):
        # In the no-WM fallback place only the initial normal window. Let the
        # application position its dialogs, popups and transient helper windows.
        if self.property(window, 68):  # WM_TRANSIENT_FOR
            return
        types = self.property(window, self.atom('_NET_WM_WINDOW_TYPE'))
        if types and self.atom('_NET_WM_WINDOW_TYPE_NORMAL') not in types:
            return
        hints = self.property(window, 40)  # WM_NORMAL_HINTS
        flags = hints[0] if len(hints) >= 15 else 0
        if flags & 1:  # explicit user-positioned geometry
            return
        available_w, available_h = self.size['width'] - 2*border, self.size['height'] - 2*border
        if fit and not (flags & 128) and (not (flags & 64) or hints[9:11] == [1, 1]):
            max_w, max_h = hints[7:9] if flags & 32 else (available_w, available_h)
            min_w, min_h = hints[5:7] if flags & 16 else (1, 1)
            if min_w <= available_w and min_h <= available_h and max_w >= min_w and max_h >= min_h:
                width, height = min(available_w,max_w), min(available_h,max_h)
        x, y = max(0,(available_w-width)//2), max(0,(available_h-height)//2)
        self.sock.sendall(struct.pack('<BBHIH2xiiII', 12,0,7,window,15,x,y,width,height))

    def has_window(self, fit):
        # The only producers on this display are this app and its private WM.
        # Ignore tiny WM ownership windows and input-only helpers.
        self.sock.sendall(struct.pack('<BBHI', 15, 0, 2, self.root))
        tree = self.reply()
        for (window,) in struct.iter_unpack('<I', tree[max(32,len(tree)-256):]):
            try:
                self.sock.sendall(struct.pack('<BBHI', 3, 0, 2, window))
                attrs = self.reply()
                if attrs[26] != 2 or struct.unpack_from('<H', attrs, 12)[0] != 1:
                    continue
                self.sock.sendall(struct.pack('<BBHI', 14, 0, 2, window))
                width, height, border = struct.unpack_from('<HHH', self.reply(), 16)
                if width >= 64 and height >= 64:
                    if self.focus_on_click and not attrs[27]:
                        self.place_window(window,width,height,border,fit)
                    return True
            except RuntimeError:
                continue
        return False

    def click_focus(self):
        if self.focus_on_click:
            self.sock.sendall(struct.pack('<BBHI', 38, 0, 2, self.root))
            child = struct.unpack_from('<I', self.reply(), 12)[0]
            if child:
                self.sock.sendall(struct.pack('<BBHII', 42, 1, 3, child, 0))

    def apply(self, event):
        kind = event['kind']
        if kind in ('move', 'down', 'up', 'wheel'):
            self.fake(6, 0, event['x'], event['y'])
        if kind in ('down', 'up'):
            button = event.get('button', 0) + 1
            if kind == 'down':
                self.click_focus()
                self.buttons.add(button)
            else:
                self.buttons.discard(button)
            self.fake(4 if kind == 'down' else 5, button)
        elif kind == 'wheel':
            for delta, negative, positive in ((event['deltaY'], 4, 5), (event['deltaX'], 6, 7)):
                for _ in range(min(8, math.ceil(abs(delta) / 100))):
                    button = negative if delta < 0 else positive
                    self.fake(4, button)
                    self.fake(5, button)
        elif kind == 'key':
            code = keycode(event)
            if not code:
                return False
            if event['down']:
                self.keys.add(code)
            else:
                self.keys.discard(code)
            self.fake(2 if event['down'] else 3, code)
        elif kind == 'text':
            # Applications resolve queued key events against the current keymap.
            # Give distinct committed characters distinct keycodes so an entire
            # IME commit cannot collapse to its last character. Reserve only
            # high private-display codes never used by forwarded physical keys.
            self.sock.sendall(struct.pack('<BBHI', 38, 0, 2, self.root))
            caps_lock = bool(struct.unpack_from('<H', self.reply(), 24)[0] & 2)
            held = [code for code in self.keys if code in (37,50,62,64,105,108,133,134)]
            for code in held:
                self.fake(3, code)
            try:
                for char in event['text']:
                    value = ord(char)
                    ordinary = self.printable.get(value)
                    if ordinary:
                        code, shift = ordinary
                        if caps_lock and (65 <= value <= 90 or 97 <= value <= 122):
                            shift = not shift
                        if shift:
                            self.fake(2, 50)
                        self.fake(2, code)
                        self.fake(3, code)
                        if shift:
                            self.fake(3, 50)
                        continue
                    if not self.text_slots:
                        raise RuntimeError('Private display has no available Unicode input keys')
                    sym = value if value < 256 else 0x01000000 | value
                    code = self.text_mapping.get(sym)
                    if code is None:
                        code = self.text_slots[self.next_slot]
                        self.next_slot = (self.next_slot + 1) % len(self.text_slots)
                        previous = self.slot_use.get(code)
                        if previous:
                            old_symbol, used = previous
                            remaining = used + 0.1 - time.monotonic()
                            if remaining > 0:
                                time.sleep(remaining)
                            self.text_mapping.pop(old_symbol, None)
                        self.sock.sendall(struct.pack('<BBHBB2xIIII', 100, 1, 6, code, 4, sym, sym, sym, sym))
                        self.text_mapping[sym] = code
                    self.slot_use[code] = (sym, time.monotonic())
                    self.fake(2, code)
                    self.fake(3, code)
            finally:
                for code in held:
                    self.fake(2, code)
        elif kind == 'release':
            for code in self.keys:
                self.fake(3, code)
            for button in self.buttons:
                self.fake(5, button)
            self.keys.clear()
            self.buttons.clear()
        return True


class Video:
    """ffmpeg, which encodes the display for as long as somebody looks."""

    def __init__(self, ffmpeg, env, size):
        # In this container the length of a picture comes before it, so it can
        # be passed on at once. Unchanged pictures are left out but for one a
        # second, which is whole: that is where somebody else can begin.
        self.child = subprocess.Popen([
            ffmpeg, '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'x11grab', '-framerate', '30',
            '-video_size', '%dx%d' % size, '-draw_mouse', '0', '-probesize', '32', '-analyzeduration', '0', '-i', env['DISPLAY'],
            '-fps_mode', 'vfr', '-force_key_frames', 'expr:gte(t,n_forced)', '-an', '-threads', '2',
            '-vf', 'mpdecimate=max=29:hi=1:lo=1:frac=0,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'baseline', '-crf', '20',
            '-maxrate', '12M', '-bufsize', '6M', '-bf', '0', '-refs', '1', '-g', '60',
            '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
            '-flush_packets', '1', '-flvflags', 'no_duration_filesize', '-f', 'flv', 'pipe:1',
        ], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.size = size
        self.buffer = bytearray()
        self.skip = 13  # the header of the file
        self.parameters = b''

    def read(self):
        """Pass on what there is. False at the end."""
        chunk = os.read(self.child.stdout.fileno(), 1 << 18)
        self.buffer += chunk
        while True:
            if self.skip:
                gone = min(self.skip, len(self.buffer))
                del self.buffer[:gone]
                self.skip -= gone
            if self.skip or len(self.buffer) < 11:
                return bool(chunk)
            size = int.from_bytes(self.buffer[1:4], 'big')
            if len(self.buffer) < 11 + size:
                return bool(chunk)
            kind, tag = self.buffer[0], bytes(self.buffer[11:11 + size])
            del self.buffer[:11 + size]
            self.skip = 4
            if kind == 9 and len(tag) > 5:
                self.picture(tag[0] >> 4 == 1, tag[1], tag[5:])

    def picture(self, key, kind, data):
        if kind == 0:  # how the pictures are encoded, once at the start
            parts, at = [], 6
            for count in (data[5] & 31, None):
                if count is None:
                    count, at = data[at], at + 1
                for _ in range(count):
                    size = int.from_bytes(data[at:at + 2], 'big')
                    parts.append(b'\0\0\0\1' + data[at + 2:at + 2 + size])
                    at += 2 + size
            self.parameters = b''.join(parts)
        elif kind == 1:
            parts, at = [self.parameters] if key else [], 0
            while at + 4 <= len(data):
                size = int.from_bytes(data[at:at + 4], 'big')
                parts.append(b'\0\0\0\1' + data[at + 4:at + 4 + size])
                at += 4 + size
            packet = b''.join(parts)
            send(len(packet), self.size[0] << 16 | self.size[1], KEY if key else 0, packet)

    def close(self):
        self.child.kill()
        self.child.wait()
        self.child.stdout.close()


def children():
    with open('/proc/self/task/%d/children' % os.getpid()) as source:
        return [int(value) for value in source.read().split()]

def reap(pid):
    try:
        return bool(os.waitpid(pid, os.WNOHANG)[0])
    except ChildProcessError:
        return True

def stop_tree():
    # Whatever loses its parent becomes our child, whichever group or session it
    # has moved to. So this ends only when nothing is left.
    deadline = time.monotonic() + 1.5
    while True:
        living = [pid for pid in children() if not reap(pid)]
        if not living:
            return
        sig = signal.SIGKILL if time.monotonic() >= deadline else signal.SIGTERM
        for pid in living:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass
        time.sleep(0.03)

def terminated(signum, frame):
    raise SystemExit(128 + signum)


# Nothing but our own messages may reach our output, and what these say is of no
# use to whoever reads what the app printed.
QUIET = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

class Blocked(Exception):
    """Something has to be installed first."""

def tool(name):
    path = shutil.which(name, path=TOOLS)
    if not path:
        raise Blocked(name)
    return path

def xauthority(path, cookie):
    def field(value):
        return struct.pack('>H', len(value)) + value
    with open(path, 'xb') as stream:
        stream.write(struct.pack('>H', 65535) + field(b'') + field(b'') + field(b'MIT-MAGIC-COOKIE-1') + field(cookie))

# One desktop that is all windows: what a manager usually offers beside them, such
# as other desktops at a turn of the wheel, would only make the app disappear.
def openbox(directory, fill):
    def bind(button, action, *does):
        return '<mousebind button="%s" action="%s">%s</mousebind>' % (button, action, ''.join('<action name="%s"/>' % name for name in does))
    front = ''.join(bind(button, 'Press', 'Focus', 'Raise') for button in ('Left', 'Middle', 'Right'))
    contexts = {
        'Client': front,
        'Titlebar': front + bind('Left', 'Drag', 'Move') + bind('Left', 'DoubleClick', 'ToggleMaximize'),
        'Close': front + bind('Left', 'Click', 'Close'),
        'Maximize': front + bind('Left', 'Click', 'ToggleMaximize'),
        **{edge: bind('Left', 'Drag', 'Resize') for edge in ('Top', 'Bottom', 'Left', 'Right', 'TLCorner', 'TRCorner', 'BLCorner', 'BRCorner')},
    }
    path = os.path.join(directory, 'openbox.xml')
    with open(path, 'x') as stream:
        stream.write('<?xml version="1.0"?><openbox_config xmlns="http://openbox.org/3.4/rc"><theme><titleLayout>LMC</titleLayout></theme>'
                     '<desktops><number>1</number><popupTime>0</popupTime></desktops><focus><focusNew>yes</focusNew></focus><mouse>'
                     + ''.join('<context name="%s">%s</context>' % item for item in contexts.items()) + '</mouse><applications>'
                     + ('<application type="normal"><maximized>yes</maximized></application>' if fill else '') + '</applications></openbox_config>')
    return ['--sm-disable', '--config-file', path]

def session(directory, size, fill):
    """A display, folders and a message bus that no other program shares."""
    env = os.environ.copy()
    for key in ('DISPLAY', 'WAYLAND_DISPLAY', 'WAYLAND_SOCKET', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS',
                'DBUS_SESSION_BUS_PID', 'DBUS_STARTER_ADDRESS', 'SESSION_MANAGER', 'DESKTOP_STARTUP_ID',
                'XDG_ACTIVATION_TOKEN', 'XDG_CURRENT_DESKTOP'):
        env.pop(key, None)
    for name in ('RUNTIME', 'CONFIG', 'DATA', 'CACHE', 'STATE'):
        path = os.path.join(directory, name.lower())
        os.mkdir(path, 0o700)
        env['XDG_' + name + ('_DIR' if name == 'RUNTIME' else '_HOME')] = path
    cookie = os.urandom(16)
    auth = os.path.join(directory, 'Xauthority')
    xauthority(auth, cookie)
    env.update(XAUTHORITY=auth, XDG_SESSION_TYPE='x11', GDK_BACKEND='x11', QT_QPA_PLATFORM='xcb', ELECTRON_OZONE_PLATFORM_HINT='x11')
    reader, writer = os.pipe()
    try:
        services = [subprocess.Popen([tool('Xvfb'), '-displayfd', str(writer), '-auth', auth, '-screen', '0', '%dx%dx24' % size,
                                      '-nolisten', 'tcp', '-noreset'], pass_fds=(writer,), env=env, **QUIET)]
    finally:
        os.close(writer)
    number, deadline = b'', time.monotonic() + 10
    with os.fdopen(reader, 'rb', 0) as said:
        while not number.endswith(b'\n'):
            if not select.select([said], [], [], max(0, deadline - time.monotonic()))[0]:
                raise RuntimeError('The private display did not start in time.')
            part = said.read(16)
            if not part:
                raise RuntimeError('The private display could not be started.')
            number += part
    env['DISPLAY'] = ':%d' % int(number)
    display = Display(int(number), cookie, {'width': size[0], 'height': size[1]})
    # Many programs do without a bus, and most do without a window manager.
    bus = shutil.which('dbus-daemon', path=TOOLS)
    if bus:
        address = os.path.join(directory, 'bus')
        env['DBUS_SESSION_BUS_ADDRESS'] = 'unix:path=' + address
        services.append(subprocess.Popen([bus, '--session', '--nofork', '--address=' + env['DBUS_SESSION_BUS_ADDRESS']], env=env, **QUIET))
        deadline = time.monotonic() + 3
        while not os.path.exists(address) and services[-1].poll() is None and time.monotonic() < deadline:
            time.sleep(0.01)
    manager = next(filter(None, (shutil.which(name, path=TOOLS) for name in ('openbox', 'fluxbox', 'xfwm4', 'twm'))), None)
    if manager:
        arguments = openbox(directory, fill) if manager.endswith('/openbox') else []
        services.append(subprocess.Popen([manager, *arguments], env=env, **QUIET))
    else:
        display.focus_on_click = True
    return env, display, services


class Host:
    def __init__(self, order, directory):
        self.order = order
        self.size = (order['width'], order['height'])
        self.env, self.display, self.services = session(directory, self.size, order['fill'])
        self.ffmpeg = order.get('ffmpeg') or shutil.which('ffmpeg', path=self.env.get('PATH', '') + ':' + TOOLS)
        self.watching = False
        self.window = False
        self.video = None
        # In our process group, which the engine ends should we not be able to.
        self.app = subprocess.Popen([order['program'], *order['arguments']], env=self.env, stdin=subprocess.DEVNULL, stdout=2)

    def still(self, number):
        if not self.window or not self.ffmpeg:
            return receipt(number, UNAVAILABLE)
        scale = "scale='min(1,%d/max(iw,ih))*iw':-1" % LARGEST_STILL
        made = subprocess.run([self.ffmpeg, '-loglevel', 'error', '-nostdin', '-f', 'x11grab', '-video_size', '%dx%d' % self.size,
                               '-draw_mouse', '0', '-i', self.env['DISPLAY'], '-frames:v', '1', '-vf', scale, '-c:v', 'png', '-f', 'image2pipe', '-'],
                              env=self.env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8)
        if made.stdout:
            send(len(made.stdout), number, STILL, made.stdout)
        else:
            receipt(number, UNAVAILABLE)

    def look(self):
        """Begin to show the display once there is something on it."""
        if not self.watching or self.video:
            return
        if not self.window:
            tell('screen waiting')
        elif not self.ffmpeg:
            self.watching = False
            tell('screen failed ffmpeg is not installed on this machine.')
        else:
            self.video = Video(self.ffmpeg, self.env, self.size)

    def leave(self):
        self.watching = False
        if self.video:
            self.video.close()
            self.video = None

    def obey(self, line):
        order = json.loads(line)
        number, kind = order.get('id', 0), order['kind']
        if kind in ('watch', 'unwatch'):
            self.leave()
            self.watching = kind == 'watch'
            receipt(number, ACCEPTED)
            self.look()
        elif kind == 'still':
            self.still(number)
        else:
            receipt(number, ACCEPTED if self.display.apply(order) else UNAVAILABLE)

    def run(self):
        """Until the app has ended by itself, with its exit code, or the engine wants it to."""
        buffer = b''
        while True:
            if not self.window and self.display.has_window(self.order['fill']):
                self.window = True
                tell('window')
                self.look()
            code = self.app.poll()
            if code is not None:
                ours = {service.pid for service in self.services} | ({self.video.child.pid} if self.video else set())
                if all(pid in ours or reap(pid) for pid in children()):
                    return code if code >= 0 else 128 - code
            if any(service.poll() is not None for service in self.services[:1]):
                raise RuntimeError('The private display has ended.')
            sources = [0] + ([self.video.child.stdout] if self.video else [])
            ready = select.select(sources, [], [], 0.4 if self.window else 0.12)[0]
            if self.video and self.video.child.stdout in ready and not self.video.read():
                self.leave()
                tell('screen failed ffmpeg could not encode the display.')
            if 0 in ready:
                chunk = os.read(0, 16384)
                if not chunk:
                    return None
                buffer += chunk
                while b'\n' in buffer:
                    line, buffer = buffer.split(b'\n', 1)
                    self.obey(line)


def main():
    signal.signal(signal.SIGTERM, terminated)
    line = b''
    while not line.endswith(b'\n'):
        # One byte at a time: what follows belongs to `run`.
        part = os.read(0, 1)
        if not part:
            return
        line += part
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0):  # PR_SET_CHILD_SUBREAPER
        raise RuntimeError('This system cannot keep track of the processes of an app.')
    directory = tempfile.mkdtemp(prefix='display-', dir=os.environ['ELEVENEX_TASK_APP_RUNTIME_DIR'])
    try:
        host = Host(json.loads(line), directory)
        tell('started')
        code = host.run()
    finally:
        stop_tree()
        shutil.rmtree(directory, ignore_errors=True)
    tell('exited %d' % (code or 0))

if __name__ == '__main__':
    try:
        main()
    except Blocked:
        tell('problem linux-display-tools')
    except FileNotFoundError as error:
        tell('failed %s was not found.' % (error.filename or 'The program'))
    except Exception as error:
        tell('failed ' + (str(error)[:300] or type(error).__name__))
