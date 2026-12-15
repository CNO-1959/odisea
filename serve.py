"""Serve Odisea, the trip planner, on http://localhost:8440.

Without --root it only delivers the app's own files and each browser opens a folder itself.
With --root (server mode) it also reads and writes the trips in that folder, so every browser
that can reach it works on the same trips, phones included.

    python serve.py                         # port 8440
    python serve.py 8450                    # another port
    python serve.py --open                  # also open the browser (used by Odisea.bat)
    python serve.py --root D:/Dropbox/My_Trips --allow-host desktop.tail1234.ts.net

It listens on this computer only. `tailscale serve` passes on requests from your other devices.
"""
import argparse
import functools
import hashlib
import http.server
import json
import os
import platform
import re
import shutil
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

CLIENT_HEADER = "X-Odisea"  # on every API request; other web sites cannot send it
MAX_BODY = 11 * 1024 * 1024  # the app limits attachments to 10 MB
RESERVED = re.compile(r"^(con|prn|aux|nul|com\d|lpt\d)(\.|$)", re.I)


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def check_name(name):
    """One file or folder name: nothing that Windows reads as a path, stream, device or hidden file."""
    if (not name or len(name) > 200 or name[0] in ".~" or name[-1] in ". "
            or re.search(r'[<>:"/\\|?*\x00-\x1f]', name) or RESERVED.match(name)):
        raise ApiError(400, f"Not an allowed name: {name!r}")
    return name


def check_path(path):
    """The paths the app uses; everything else in the folder is out of reach."""
    parts = path.split("/")
    is_trip = parts[0] == "trips" and (
        len(parts) == 3 and parts[2] == "trip.json"
        or len(parts) == 4 and parts[2] in ("attachments", "exports", "conflicts"))
    if not is_trip and not (parts[0] == ".trash" and len(parts) == 2):
        raise ApiError(400, f"Not an allowed path: {path!r}")
    for part in parts[1:]:
        check_name(part)
    return parts


class TripStore:
    """The trips folder. A file's version ("rev") changes whenever the file does, whoever changed it."""

    def __init__(self, root, retry_delays=(0.25, 0.75, 2.0)):
        self.root = Path(root).resolve(strict=True)
        self.lock = threading.RLock()
        self.retry_delays = retry_delays

    def _retry(self, fn):
        """Dropbox or a virus scanner may hold a file for a moment."""
        for delay in (*self.retry_delays, None):
            try:
                return fn()
            except PermissionError:
                if delay is None:
                    raise
                time.sleep(delay)

    def _inside(self, target):
        if not target.resolve().is_relative_to(self.root):  # a link that leaves the folder
            raise ApiError(400, "Not an allowed path")
        return target

    def _file(self, path):
        return self._inside(self.root.joinpath(*check_path(path)))

    def _check_root(self):
        if not self.root.is_dir():  # an unplugged drive must not look like "no trips"
            raise ApiError(503, "The trips folder is not available")

    @staticmethod
    def _rev(target):
        try:
            st = target.stat()
        except (FileNotFoundError, NotADirectoryError):
            return None
        return f"{st.st_mtime_ns}-{st.st_size}"

    def list_trips(self):
        self._check_root()
        trips = self.root / "trips"
        out = []
        for folder in sorted(trips.iterdir()) if trips.is_dir() else []:
            try:
                check_name(folder.name)
            except ApiError:
                continue
            names = [p.name for p in folder.iterdir() if p.is_file()] if folder.is_dir() else []
            rev = self._rev(folder / "trip.json") if "trip.json" in names else None
            conflicts = [n for n in names if "conflicted copy" in n.lower()]
            if rev or conflicts:
                out.append({"dir": folder.name, "rev": rev, "conflicts": conflicts})
        return out

    def read(self, path):
        target = self._file(path)
        self._check_root()
        with self.lock:
            rev = self._rev(target)
            if rev is None or not target.is_file():
                raise ApiError(404, "No such file")
            return self._retry(target.read_bytes), rev

    def write(self, path, data, rev):
        """rev: a version = only over that one, "new" = only as a new file, "any" = always."""
        target = self._file(path)
        self._check_root()
        with self.lock:
            now = self._rev(target)
            if rev != "any" and now != (None if rev == "new" else rev):
                raise ApiError(409, "The file was changed elsewhere")
            target.parent.mkdir(parents=True, exist_ok=True)
            # Dropbox does not sync names like "~….tmp".
            temp = target.with_name(f"~{hashlib.sha1(target.name.encode()).hexdigest()[:12]}.tmp")
            try:
                temp.write_bytes(data)
                self._retry(lambda: os.replace(temp, target))  # readers see the old or the new file, never half
            finally:
                temp.unlink(missing_ok=True)
            return self._rev(target)

    def trash(self, path, name):
        """Move a trip folder or an attachment into .trash/."""
        parts = path.split("/")
        if len(parts) == 2 and parts[0] == "trips":
            source = self._inside(self.root / "trips" / check_name(parts[1]))
        elif len(parts) == 4 and parts[2] == "attachments":
            source = self._file(path)
        else:
            raise ApiError(400, f"Not an allowed path: {path!r}")
        check_name(name)
        self._check_root()
        with self.lock:
            if not source.exists():
                return
            trash = self.root / ".trash"
            trash.mkdir(exist_ok=True)
            target, n = trash / name, 2
            while target.exists():
                target, n = trash / f"{n}-{name}", n + 1
            self._retry(lambda: shutil.move(source, target))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".webmanifest": "application/manifest+json",
    }
    timeout = 60

    def __init__(self, *args, store=None, hosts=(), test=False, **kwargs):
        self.store, self.hosts, self.test = store, hosts, test
        super().__init__(*args, **kwargs)

    def end_headers(self):
        # Files are revalidated on every load, so an update is never hidden by a stale copy.
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def log_request(self, code="-", size="-"):
        if self.command not in ("GET", "HEAD") or int(code) >= 400:  # changes and problems only
            super().log_request(int(code), size)

    def _host_ok(self):
        """Refuse names we do not serve, so no web page can reach us by pointing its own name here."""
        host = re.sub(r":\d+$", "", (self.headers.get("Host") or "").strip().lower())
        return host in self.hosts

    def do_HEAD(self):
        if self._host_ok():
            super().do_HEAD()
        else:
            self.send_error(403, "Host not allowed")

    def do_GET(self):
        if self.path.startswith("/api/"):
            self._api()
        elif self._host_ok():
            super().do_GET()
        else:
            self.send_error(403, "Host not allowed")

    def do_PUT(self):
        self._api()

    def do_POST(self):
        self._api()

    def _body(self):
        try:
            length = int(self.headers.get("Content-Length") or "")
        except ValueError:
            raise ApiError(411, "Content-Length is missing") from None
        if not 0 <= length <= MAX_BODY:
            raise ApiError(413, "The file is too large")
        data = self.rfile.read(length)
        if len(data) != length:
            raise ApiError(400, "The upload was cut off")
        return data

    def _answer(self, status, body, headers=()):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
            headers = [("Content-Type", "application/json"), *headers]
        self.send_response(status)
        for name, value in headers:
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _api(self):
        try:
            if not self._host_ok():
                raise ApiError(403, "Host not allowed")
            if self.headers.get(CLIENT_HEADER) != "1":
                raise ApiError(403, f"The {CLIENT_HEADER} header is missing")
            if self.store is None:
                raise ApiError(404, "This server only delivers the app")
            url = urllib.parse.urlsplit(self.path)
            query = dict(urllib.parse.parse_qsl(url.query, keep_blank_values=True))
            route = (self.command, url.path)
            if route == ("GET", "/api/info"):
                root = self.store.root
                self._answer(200, {
                    "app": "odisea", "id": hashlib.sha256(str(root).lower().encode()).hexdigest()[:12],
                    "computer": platform.node(), "folder": root.name, "test": self.test,
                })
            elif route == ("GET", "/api/trips"):
                self._answer(200, self.store.list_trips())
            elif route == ("GET", "/api/file"):
                data, rev = self.store.read(query.get("path", ""))
                self._answer(200, data, [
                    ("Content-Type", "application/octet-stream"), ("Content-Disposition", "attachment"), ("X-Rev", rev)])
            elif route == ("PUT", "/api/file"):
                data = self._body()
                self._answer(200, {"rev": self.store.write(query.get("path", ""), data, query.get("rev", ""))})
            elif route == ("POST", "/api/trash"):
                self.store.trash(query.get("path", ""), query.get("name", ""))
                self._answer(200, {})
            else:
                raise ApiError(404, "No such address")
        except ApiError as e:
            self._answer(e.status, {"error": str(e)})
        except ConnectionError:
            pass  # the browser went away
        except OSError as e:
            self.log_error("%s", e)
            self._answer(500, {"error": e.strerror or str(e)})


class Server(http.server.ThreadingHTTPServer):
    # On Windows, address reuse would let two programs share one port and answer at random.
    allow_reuse_address = sys.platform != "win32"
    # A page load asks for some 15 files at once. With Python's default of 5 waiting connections,
    # Tailscale is refused on the rest, answers 502 for them, and the app never starts.
    request_queue_size = 128


def make_server(port=8440, root=None, allow_hosts=(), test=False):
    hosts = {"localhost", "127.0.0.1", *(h.lower() for h in allow_hosts)}
    handler = functools.partial(
        Handler, directory=str(Path(__file__).parent / "app"), store=TripStore(root) if root else None, hosts=hosts, test=test)
    return Server(("127.0.0.1", port), handler)


def make_server_when_free(wait, *args):
    """After a restart the old server may hold the port for a moment: keep trying for `wait` seconds."""
    give_up = time.monotonic() + wait
    while True:
        try:
            return make_server(*args)
        except OSError:
            if time.monotonic() >= give_up:
                raise
            time.sleep(0.5)


def already_running(url):
    """True when the program on this port is Odisea itself."""
    try:
        with urllib.request.urlopen(url, timeout=3) as page:
            return b"<title>Odisea</title>" in page.read(5000)
    except OSError:
        return False


def main():
    parser = argparse.ArgumentParser(description="Serve Odisea, the trip planner.")
    parser.add_argument("port", nargs="?", type=int, default=8440)
    parser.add_argument("--open", action="store_true", help="open the app in the browser")
    parser.add_argument("--root", help="server mode: the folder that holds the trips")
    parser.add_argument("--allow-host", action="append", default=[], help="another name this server may be reached by")
    parser.add_argument("--log", help="write messages to this file (needed when running without a window)")
    parser.add_argument("--test", action="store_true", help="let tests.html write to --root (use an empty scratch folder)")
    args = parser.parse_args()
    if args.log:
        log = Path(args.log)
        if log.exists() and log.stat().st_size > 1_000_000:
            os.replace(log, log.with_suffix(".old.log"))
        sys.stdout = sys.stderr = open(log, "a", encoding="utf-8", buffering=1)

    url = f"http://localhost:{args.port}"
    if args.root and not Path(args.root).is_dir():
        sys.exit(f"Folder not found: {args.root}")
    try:
        # Only the unattended server (the scheduled task) waits; at a prompt, say at once what is wrong.
        httpd = make_server_when_free(60 if args.log else 0, args.port, args.root, args.allow_host, args.test)
    except OSError as e:
        if args.open and already_running(url):
            webbrowser.open(url)
            return
        sys.exit(f"Port {args.port} is not available ({e.strerror}). Try another one: python serve.py {args.port + 1}")
    with httpd:
        print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} Odisea: {url}  (Ctrl+C or close this window to stop)", flush=True)
        if args.root:
            print(f"Trips in {args.root}; answers to {', '.join(['localhost', *args.allow_host])}", flush=True)
        if args.open:
            webbrowser.open(url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
