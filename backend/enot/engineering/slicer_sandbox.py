"""Run the native slicer inside its mount namespace with a narrow syscall policy."""

import ctypes as ct
import errno
import os
import resource
import shutil
import subprocess
import sys
from pathlib import Path


class Arg(ct.Structure):
    _fields_ = [("arg", ct.c_uint), ("op", ct.c_int), ("a", ct.c_uint64), ("b", ct.c_uint64)]


def restrict_syscalls():
    lib = ct.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [ct.c_uint32]
    lib.seccomp_init.restype = ct.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [ct.c_char_p]
    lib.seccomp_rule_add_array.argtypes = [
        ct.c_void_p,
        ct.c_uint32,
        ct.c_int,
        ct.c_uint,
        ct.POINTER(Arg),
    ]
    lib.seccomp_load.argtypes = [ct.c_void_p]
    lib.seccomp_release.argtypes = [ct.c_void_p]
    ctx = lib.seccomp_init(0x7FFF0000)
    if not ctx:
        raise RuntimeError("could not initialize seccomp")

    def deny(name, error=errno.EPERM, arg=None):
        number = lib.seccomp_syscall_resolve_name(name.encode())
        if (
            number >= 0
            and lib.seccomp_rule_add_array(
                ctx,
                0x00050000 | error,
                number,
                int(arg is not None),
                arg,
            )
            != 0
        ):
            raise RuntimeError("could not add seccomp rule")

    try:
        for syscall in (
            "socket",
            "socketpair",
            "connect",
            "fork",
            "vfork",
            "ptrace",
            "setsid",
            "setpgid",
            "process_vm_readv",
            "process_vm_writev",
            "pidfd_getfd",
            "io_uring_setup",
            "bpf",
            "perf_event_open",
            "kill",
            "pidfd_send_signal",
            "mount",
            "unshare",
            "setns",
            "execveat",
        ):
            deny(syscall)
        deny("clone3", errno.ENOSYS)
        deny(
            "clone", arg=Arg(0, 7, 0x10000, 0)
        )  # Masked equality: disallow clones without CLONE_THREAD.
        if lib.seccomp_load(ctx):
            raise RuntimeError("could not load seccomp")
    finally:
        lib.seccomp_release(ctx)


def main():
    mode, command, seconds, *arguments = sys.argv[1:]
    if mode == "mount":
        for name in ("plate.stl", "plate.3mf"):
            source = Path("/input") / name
            if source.is_file():
                shutil.copyfile(source, name)
        shutil.copyfile("/input/profile.ini", "profile.ini")
        result = subprocess.run(
            [sys.executable, "-I", __file__, "native", command, seconds, *arguments],
            stdout=subprocess.DEVNULL,
            stderr=None if os.getenv("ENOT_SYNTHETIC_SELF_TEST") else subprocess.DEVNULL,
            check=False,
        )
        if result.returncode == 0:
            with open("plate.gcode", "rb") as stream:
                shutil.copyfileobj(stream, sys.stdout.buffer)
        sys.exit(result.returncode)
    executable = Path(command).resolve()
    budget = int(seconds)
    resource.setrlimit(resource.RLIMIT_CPU, (budget, budget + 1))
    resource.setrlimit(resource.RLIMIT_AS, (1536 * 1024**2,) * 2)
    resource.setrlimit(resource.RLIMIT_FSIZE, (32 * 1024**2,) * 2)
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    restrict_syscalls()
    os.execve(executable, [str(executable), *arguments], dict(os.environ))


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError) as error:
        if os.getenv("ENOT_SYNTHETIC_SELF_TEST"):
            print(error, file=sys.stderr)
        sys.exit(90)
