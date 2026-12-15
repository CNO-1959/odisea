"""Serve the trip planner on http://localhost:8440.

Only serves the app's own files; the browser reads and writes the trips itself.
Files are revalidated on every load, so an update is never hidden by a stale copy.

    python serve.py          # port 8440
    python serve.py 8450     # another port
    python serve.py --open   # also open it in the browser (used by "Trip_planner.bat")
"""
import functools
import http.server
import sys
import urllib.request
import webbrowser
from pathlib import Path


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".webmanifest": "application/manifest+json",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


class Server(http.server.ThreadingHTTPServer):
    # On Windows, address reuse would let two programs share one port and answer at random.
    allow_reuse_address = sys.platform != "win32"


def already_running(url):
    """True when the program on this port is the trip planner itself."""
    try:
        with urllib.request.urlopen(url, timeout=3) as page:
            return b"<title>Trip planner</title>" in page.read(5000)
    except OSError:
        return False


def main():
    args = sys.argv[1:]
    open_browser = "--open" in args
    ports = [a for a in args if a != "--open"]
    port = int(ports[0]) if ports else 8440
    url = f"http://localhost:{port}"
    folder = Path(__file__).parent / "app"
    handler = functools.partial(NoCacheHandler, directory=str(folder))
    try:
        httpd = Server(("127.0.0.1", port), handler)
    except OSError as e:
        if open_browser and already_running(url):
            webbrowser.open(url)
            return
        sys.exit(f"Port {port} is not available ({e.strerror}). Try another one: python serve.py {port + 1}")
    with httpd:
        print(f"Trip planner: {url}  (Ctrl+C or close this window to stop)", flush=True)
        if open_browser:
            webbrowser.open(url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
