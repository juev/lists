#!/usr/bin/env python3
"""Disposable loopback WsgiDAV server for the WebDAV product acceptance harness.

Usage: dav_server.py ROOT ORIGIN USERNAME PASSWORD

Binds 127.0.0.1 on an ephemeral port and prints `READY <port>` on stdout. The
root is a disposable fixture copy supplied by the harness; nothing else is
served or exposed. CORS allows only the exact app origin and the methods the
browser product path uses.
"""
import sys

from cheroot import wsgi
from wsgidav.fs_dav_provider import FilesystemProvider
from wsgidav.wsgidav_app import WsgiDAVApp


def main():
    root, origin, username, password = sys.argv[1:5]
    config = dict(
        host="127.0.0.1",
        provider_mapping={"/": FilesystemProvider(root, readonly=False)},
        http_authenticator=dict(
            accept_basic=True,
            accept_digest=False,
            default_to_digest=False,
        ),
        simple_dc={"user_mapping": {"*": {username: {"password": password}}}},
        cors=dict(
            allow_origin=origin,
            allow_methods=["GET", "PROPFIND", "OPTIONS", "PUT", "MKCOL", "DELETE"],
            allow_headers=["Depth", "Content-Type", "Authorization", "If-None-Match", "If-Match"],
            expose_headers=["ETag", "DAV"],
            max_age=0,
        ),
        dir_browser={"enable": False},
        logging={"enable": False},
        verbose=0,
    )
    app = WsgiDAVApp(config)
    server = wsgi.Server(("127.0.0.1", 0), app)
    server.prepare()
    print("READY %d" % server.socket.getsockname()[1], flush=True)
    try:
        server.serve()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
