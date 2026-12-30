"""A small SSH server that shows a folder as the robot's disk. Read-only, like we treat the real one."""

from __future__ import annotations

import hashlib
import os
import socket
import threading
import time
from pathlib import Path

import paramiko


class _Handle(paramiko.SFTPHandle):
    def stat(self):
        return paramiko.SFTPAttributes.from_stat(os.fstat(self.readfile.fileno()))


def _sftp(root: Path, writes: list[str]):
    class Files(paramiko.SFTPServerInterface):
        def list_folder(self, path):
            try:
                return [paramiko.SFTPAttributes.from_stat(p.stat(), p.name) for p in (root / path.lstrip("/")).iterdir()]
            except OSError as e:
                return paramiko.SFTPServer.convert_errno(e.errno)

        def stat(self, path):
            return paramiko.SFTPAttributes.from_stat((root / path.lstrip("/")).stat())

        lstat = stat

        def open(self, path, flags, attr):
            if flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT):
                writes.append(path)
                return paramiko.SFTP_PERMISSION_DENIED
            handle = _Handle(flags)
            handle.readfile = (root / path.lstrip("/")).open("rb")
            return handle

    return Files


class FakeSsh:
    def __init__(self, root: Path, port: int = 0, password: str = "systemcore"):
        self.root = root
        self.password = password
        self.writes: list[str] = []
        self.commands: list[str] = []
        self._key = paramiko.ECDSAKey.generate()
        self._sock = socket.create_server(("127.0.0.1", port))
        self.port = self._sock.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                conn, _ = self._sock.accept()
            except OSError:
                return
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            t = paramiko.Transport(conn)
            t.add_server_key(self._key)
            t.set_subsystem_handler("sftp", paramiko.SFTPServer, _sftp(self.root, self.writes))
            try:
                t.start_server(server=_Login(self))
            except (paramiko.SSHException, EOFError):
                pass

    def stop(self):
        self._sock.close()


class _Login(paramiko.ServerInterface):
    def __init__(self, ssh: FakeSsh):
        self.ssh = ssh

    def check_auth_password(self, username, password):
        ok = (username, password) == ("systemcore", self.ssh.password)
        return paramiko.AUTH_SUCCESSFUL if ok else paramiko.AUTH_FAILED

    def get_allowed_auths(self, username):
        return "password"

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED

    def check_channel_exec_request(self, channel, command):
        command = command.decode()
        self.ssh.commands.append(command)

        def answer():
            time.sleep(0.05)  # the client has to hear "yes" to the command first
            if command == "date +%s":
                out = str(int(time.time()))
            else:
                path = command.removeprefix("sha256sum -- ").strip("'")
                out = f"{hashlib.sha256((self.ssh.root / path.lstrip('/')).read_bytes()).hexdigest()}  {path}"
            channel.sendall(out.encode() + b"\n")
            channel.send_exit_status(0)
            channel.close()

        threading.Thread(target=answer, daemon=True).start()
        return True
