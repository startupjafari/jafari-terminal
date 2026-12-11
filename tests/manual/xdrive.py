#!/usr/bin/env python3
"""Minimal X11 driver for smoke-testing the real Jafari Terminal window on Linux.

There is no WebDriver for WebKitGTK on the dev machine (webkit2gtk-driver is
not installed), so this talks to the X server directly: it finds the window by
title, sends synthetic input through the XTest extension and captures the
window as PNG. Only the Python standard library and libX11/libXtst are used.

Run the app with GDK_BACKEND=x11 so its window is an X11 window.

  xdrive.py shot OUT.png            capture the Jafari Terminal window
  xdrive.py click X Y               click at window-relative coordinates
  xdrive.py type TEXT               type ASCII text (\\n = Enter)
  xdrive.py key NAME [MODS...]      press a key, e.g. "key c ctrl shift"
  xdrive.py geometry                print window x y width height
  xdrive.py close                   ask the window to close (WM_DELETE_WINDOW)
"""

import ctypes
import ctypes.util
import struct
import subprocess
import sys
import time
import zlib

TITLE = "Jafari Terminal"

x11 = ctypes.cdll.LoadLibrary("libX11.so.6")
xtst = ctypes.cdll.LoadLibrary("libXtst.so.6")

x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XStringToKeysym.restype = ctypes.c_ulong
x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
x11.XKeysymToKeycode.restype = ctypes.c_ubyte
x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XFlush.argtypes = [ctypes.c_void_p]
x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XGetImage.restype = ctypes.c_void_p
x11.XGetImage.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
                          ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int]
x11.XRaiseWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XSetInputFocus.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]


class XImage(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_int), ("height", ctypes.c_int), ("xoffset", ctypes.c_int),
        ("format", ctypes.c_int), ("data", ctypes.POINTER(ctypes.c_ubyte)),
        ("byte_order", ctypes.c_int), ("bitmap_unit", ctypes.c_int),
        ("bitmap_bit_order", ctypes.c_int), ("bitmap_pad", ctypes.c_int),
        ("depth", ctypes.c_int), ("bytes_per_line", ctypes.c_int),
        ("bits_per_pixel", ctypes.c_int),
    ]


def titled(line):
    """The window's title is TITLE, or «<active tab> — TITLE» once a tab is open
    (apps/desktop/src/app/windowTitle.ts)."""
    return f'"{TITLE}"' in line or f' \u2014 {TITLE}"' in line


def find_window():
    """Returns (id, x, y, w, h) of the largest top-level window titled TITLE."""
    out = subprocess.run(["xwininfo", "-root", "-tree"], capture_output=True, text=True).stdout
    best = None
    for line in out.splitlines():
        line = line.strip()
        if not titled(line):
            continue
        wid = int(line.split()[0], 16)
        info = subprocess.run(["xwininfo", "-id", hex(wid)], capture_output=True, text=True).stdout
        vals = {}
        for l in info.splitlines():
            l = l.strip()
            for key in ("Absolute upper-left X", "Absolute upper-left Y", "Width", "Height", "Map State"):
                if l.startswith(key + ":"):
                    vals[key] = l.split(":", 1)[1].strip()
        if vals.get("Map State") != "IsViewable":
            continue
        geo = (wid, int(vals["Absolute upper-left X"]), int(vals["Absolute upper-left Y"]),
               int(vals["Width"]), int(vals["Height"]))
        if best is None or geo[3] * geo[4] > best[3] * best[4]:
            best = geo
    if best is None:
        sys.exit(f"window {TITLE!r} not found")
    return best


def display():
    d = x11.XOpenDisplay(None)
    if not d:
        sys.exit("cannot open X display")
    return d


x11.XGetInputFocus.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int)]


def focus(d, wid):
    # Re-focusing an already focused window makes WebKit blur/refocus the page
    # and lose the element focus, so only do it when needed.
    cur, rev = ctypes.c_ulong(), ctypes.c_int()
    x11.XGetInputFocus(d, ctypes.byref(cur), ctypes.byref(rev))
    if cur.value == wid:
        return
    x11.XRaiseWindow(d, wid)
    x11.XSetInputFocus(d, wid, 1, 0)
    x11.XSync(d, 0)
    time.sleep(0.2)


def click(rx, ry):
    d = display()
    wid, x, y, _, _ = find_window()
    focus(d, wid)
    xtst.XTestFakeMotionEvent(d, -1, x + rx, y + ry, 0)
    x11.XSync(d, 0)
    time.sleep(0.05)
    xtst.XTestFakeButtonEvent(d, 1, 1, 0)
    xtst.XTestFakeButtonEvent(d, 1, 0, 0)
    x11.XSync(d, 0)


SHIFTED = {'!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8',
           '(': '9', ')': '0', '_': 'minus', '+': 'equal', '{': 'bracketleft', '}': 'bracketright',
           '|': 'backslash', ':': 'semicolon', '"': 'apostrophe', '<': 'comma', '>': 'period',
           '?': 'slash', '~': 'grave'}
NAMES = {' ': 'space', '\n': 'Return', '-': 'minus', '=': 'equal', '[': 'bracketleft',
         ']': 'bracketright', '\\': 'backslash', ';': 'semicolon', "'": 'apostrophe',
         ',': 'comma', '.': 'period', '/': 'slash', '`': 'grave', '\t': 'Tab'}
MODS = {'ctrl': 'Control_L', 'shift': 'Shift_L', 'alt': 'Alt_L'}


def keycode(d, name):
    sym = x11.XStringToKeysym(name.encode())
    code = x11.XKeysymToKeycode(d, sym)
    if not code:
        sys.exit(f"no keycode for {name!r}")
    return code


def press(d, name, mods=()):
    mod_codes = [keycode(d, MODS[m]) for m in mods]
    for c in mod_codes:
        xtst.XTestFakeKeyEvent(d, c, 1, 0)
    c = keycode(d, name)
    xtst.XTestFakeKeyEvent(d, c, 1, 0)
    xtst.XTestFakeKeyEvent(d, c, 0, 0)
    for c in reversed(mod_codes):
        xtst.XTestFakeKeyEvent(d, c, 0, 0)
    x11.XSync(d, 0)
    time.sleep(0.01)


def type_text(text):
    d = display()
    wid, *_ = find_window()
    focus(d, wid)
    for ch in text:
        if ch in SHIFTED:
            press(d, SHIFTED[ch], ('shift',))
        elif ch.isupper():
            press(d, ch.lower(), ('shift',))
        else:
            press(d, NAMES.get(ch, ch))


def png(path, w, h, rgb):
    raw = b"".join(b"\x00" + rgb[y * w * 3:(y + 1) * w * 3] for y in range(h))

    def chunk(kind, data):
        c = struct.pack(">I", len(data)) + kind + data
        return c + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)))
        f.write(chunk(b"IDAT", zlib.compress(raw, 6)))
        f.write(chunk(b"IEND", b""))


def shot(path):
    d = display()
    wid, _, _, w, h = find_window()
    img_p = x11.XGetImage(d, wid, 0, 0, w, h, 0xFFFFFFFF, 2)  # ZPixmap
    if not img_p:
        sys.exit("XGetImage failed")
    img = XImage.from_address(img_p)
    if img.bits_per_pixel != 32:
        sys.exit(f"unsupported depth {img.bits_per_pixel}")
    bpl = img.bytes_per_line
    data = ctypes.string_at(img.data, bpl * h)
    rgb = bytearray(w * h * 3)
    for y in range(h):
        row = data[y * bpl:y * bpl + w * 4]
        rgb[y * w * 3:(y + 1) * w * 3] = bytes(
            b for i in range(0, len(row), 4) for b in (row[i + 2], row[i + 1], row[i]))
    png(path, w, h, bytes(rgb))
    print(f"{path} {w}x{h}")


class XClientMessageEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p), ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int), ("data", ctypes.c_long * 5),
    ]


class XEvent(ctypes.Union):
    _fields_ = [("xclient", XClientMessageEvent), ("pad", ctypes.c_long * 24)]


def close_window():
    """What the window manager's close button does: a WM_DELETE_WINDOW request."""
    d = display()
    wid, *_ = find_window()
    x11.XInternAtom.restype = ctypes.c_ulong
    x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
    x11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.POINTER(XEvent)]
    ev = XEvent()
    ev.xclient.type = 33  # ClientMessage
    ev.xclient.window = wid
    ev.xclient.message_type = x11.XInternAtom(d, b"WM_PROTOCOLS", 0)
    ev.xclient.format = 32
    ev.xclient.data[0] = x11.XInternAtom(d, b"WM_DELETE_WINDOW", 0)
    x11.XSendEvent(d, wid, 0, 0, ctypes.byref(ev))
    x11.XSync(d, 0)


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == "shot":
        shot(args[0])
    elif cmd == "click":
        click(int(args[0]), int(args[1]))
    elif cmd == "type":
        type_text(args[0].encode().decode("unicode_escape"))
    elif cmd == "key":
        d = display()
        wid, *_ = find_window()
        focus(d, wid)
        # "key Tab*5 shift" presses Shift+Tab five times.
        name, _, times = args[0].partition("*")
        for _ in range(int(times or 1)):
            press(d, name, tuple(args[1:]))
            time.sleep(0.04)
    elif cmd == "close":
        close_window()
    elif cmd == "geometry":
        print(*find_window()[1:])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
