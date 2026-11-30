"""Bounded format validation. This subprocess consumes bytes on stdin."""

import ctypes
import encodings.cp437
import encodings.utf_8  # noqa: F401
import errno
import io
import math
import re
import resource
import stat
import struct
import sys
import zipfile
import zlib
from pathlib import PurePosixPath
from xml.etree import ElementTree
from xml.parsers import expat  # noqa: F401  Preload XML support before enabling seccomp.


def sandbox(cpu_seconds=6, memory_mib=384):
    resource.setrlimit(resource.RLIMIT_CPU, (cpu_seconds, cpu_seconds + 1))
    resource.setrlimit(resource.RLIMIT_AS, (memory_mib * 1024**2,) * 2)
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    ctx = lib.seccomp_init(0x7FFF0000)
    if not ctx:
        raise RuntimeError("seccomp initialization failed")
    try:
        deny = 0x00050000 | errno.EPERM
        for syscall in (
            b"socket",
            b"socketpair",
            b"connect",
            b"execve",
            b"execveat",
            b"clone",
            b"clone3",
            b"fork",
            b"vfork",
            b"open",
            b"openat",
            b"openat2",
            b"creat",
            b"open_by_handle_at",
            b"ptrace",
            b"process_vm_readv",
            b"process_vm_writev",
            b"pidfd_getfd",
            b"io_uring_setup",
        ):
            number = lib.seccomp_syscall_resolve_name(syscall)
            if number >= 0 and lib.seccomp_rule_add(ctx, deny, number, 0) != 0:
                raise RuntimeError("seccomp rule creation failed")
        if lib.seccomp_load(ctx) != 0:
            raise RuntimeError("seccomp loading failed")
    finally:
        lib.seccomp_release(ctx)


def finite(values):
    return all(math.isfinite(float(value)) for value in values)


def stl(data):
    if len(data) >= 84:
        triangles = struct.unpack_from("<I", data, 80)[0]
        if triangles and len(data) == 84 + triangles * 50:
            return all(
                finite(record[:12]) for record in struct.iter_unpack("<12fH", memoryview(data)[84:])
            )
    lines = data.decode("ascii").strip().splitlines()
    if len(lines) < 9 or not lines[0].startswith("solid") or not lines[-1].startswith("endsolid"):
        return False
    body = lines[1:-1]
    if len(body) % 7:
        return False
    for start in range(0, len(body), 7):
        facet, loop, a, b, c, end_loop, end_facet = (line.split() for line in body[start : start + 7])
        if (
            facet[:2] != ["facet", "normal"]
            or len(facet) != 5
            or not finite(facet[2:])
            or loop != ["outer", "loop"]
            or end_loop != ["endloop"]
            or end_facet != ["endfacet"]
        ):
            return False
        if any(v[:1] != ["vertex"] or len(v) != 4 or not finite(v[1:]) for v in (a, b, c)):
            return False
    return bool(body)


def obj(data):
    vertices, faces, highest = 0, 0, 0
    for raw in io.BytesIO(data):
        if len(raw) > 65536 or b"\0" in raw:
            return False
        fields = raw.partition(b"#")[0].split()
        if not fields:
            continue
        tag, *values = fields
        if tag == b"v":
            if not 3 <= len(values) <= 8 or not finite(values):
                return False
            vertices += 1
        elif tag == b"f":
            if len(values) < 3:
                return False
            faces += 1
            for value in values:
                point = int(value.split(b"/", 1)[0])
                if point == 0 or point < -vertices:
                    return False
                highest = max(highest, point)
        elif tag not in {b"vt", b"vn", b"g", b"o", b"s", b"usemtl", b"mtllib", b"l", b"p"}:
            return False
    return vertices >= 3 and faces > 0 and highest <= vertices


def model_archive(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        total = 0
        names = set()
        valid_model = False
        entries = archive.infolist()
        if len(entries) > 128:
            return False
        for entry in entries:
            path = PurePosixPath(entry.filename)
            name = str(path).casefold()
            total += entry.file_size
            if (
                path.is_absolute()
                or ".." in path.parts
                or "\\" in entry.filename
                or ":" in entry.filename
                or name in names
                or stat.S_ISLNK(entry.external_attr >> 16)
                or entry.flag_bits & 1
                or entry.compress_type not in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}
                or total > 60 * 1024**2
                or entry.file_size > max(2**20, entry.compress_size * 150)
            ):
                return False
            names.add(name)
            if entry.is_dir():
                continue
            with archive.open(entry) as stream:
                payload = stream.read(entry.file_size + 1)
            if name.endswith((".model", ".rels", ".xml")):
                if re.search(rb"<!\s*(?:DOCTYPE|ENTITY)", payload, re.IGNORECASE) or b"\0" in payload:
                    return False
                root = ElementTree.fromstring(payload)
                if any(item.attrib.get("TargetMode", "").lower() == "external" for item in root.iter()):
                    return False
                if name.startswith("3d/") and name.endswith(".model"):
                    valid_model |= (
                        root.tag == "{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}model"
                    )
        return {"[content_types].xml", "_rels/.rels"} <= names and valid_model


def png(data):
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        return False
    offset, seen_header, seen_data = 8, False, False
    while len(data) - offset >= 12:
        length, kind = struct.unpack_from(">I4s", data, offset)
        end = offset + length + 12
        if end > len(data):
            return False
        payload = memoryview(data)[offset + 4 : end - 4]
        if zlib.crc32(payload) != struct.unpack_from(">I", data, end - 4)[0]:
            return False
        if not seen_header:
            if kind != b"IHDR" or length != 13:
                return False
            width, height = struct.unpack_from(">II", data, offset + 8)
            if not width or not height or width * height > 40_000_000:
                return False
            seen_header = True
        seen_data |= kind == b"IDAT" and length > 0
        if kind == b"IEND":
            return seen_data and length == 0 and end == len(data)
        offset = end
    return False


def jpg(data):
    if not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
        return False
    offset = 2
    dimensions_found = False
    while offset + 4 < len(data):
        if data[offset] != 255:
            return False
        marker = data[offset + 1]
        length = struct.unpack_from(">H", data, offset + 2)[0]
        if length < 2 or offset + 2 + length > len(data) - 2:
            return False
        if marker in {0xC0, 0xC1, 0xC2, 0xC3} and length >= 8:
            height, width = struct.unpack_from(">HH", data, offset + 5)
            dimensions_found = width > 0 and height > 0 and width * height <= 40_000_000
        if marker == 0xDA:
            return dimensions_found and offset + 2 + length < len(data) - 2
        offset += 2 + length
    return False


def pdf(data):
    return bool(re.match(rb"%PDF-[12]\.\d[\r\n]", data)) and data.rstrip().endswith(b"%%EOF")


def main():
    validators = {"stl": stl, "obj": obj, "3mf": model_archive, "png": png, "jpg": jpg, "pdf": pdf}
    sandbox()
    try:
        data = sys.stdin.buffer.read(50 * 1024**2 + 1)
        accepted = len(data) <= 50 * 1024**2 and validators[sys.argv[1]](data)
    except (
        UnicodeError,
        ValueError,
        OverflowError,
        struct.error,
        ElementTree.ParseError,
        zipfile.BadZipFile,
    ):
        accepted = False
    return 0 if accepted else 2


if __name__ == "__main__":
    # Separate infrastructure errors from invalid content. The worker retries infrastructure failures.
    sys.exit(main())
