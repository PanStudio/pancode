#!/usr/bin/env python3
# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""`gzip -n -9` on every core: pgzip.py <in >out. gzip itself needs 23 s for one bundle.

As pigz does, each block is compressed apart, primed with the 32 KiB before it, and the blocks join into one ordinary
gzip member. The block size is fixed, so the bytes depend on the input and never on the number of cores. Python and
not Node, because Node's zlib is built for speed and writes 1.5 % more.
"""
import os
import sys
import zlib
from collections import deque
from concurrent.futures import ThreadPoolExecutor

BLOCK = 1 << 20
WINDOW = 1 << 15


def compress(block: bytes, before: bytes) -> bytes:
    stream = zlib.compressobj(9, zlib.DEFLATED, -zlib.MAX_WBITS, zlib.DEF_MEM_LEVEL, zlib.Z_DEFAULT_STRATEGY, before)
    # A sync flush ends a block on a byte boundary without ending the stream.
    return stream.compress(block) + stream.flush(zlib.Z_SYNC_FLUSH)


source, target = sys.stdin.buffer, sys.stdout.buffer
cores = os.cpu_count() or 1
checksum = length = 0
before = b""
# No name and no time, as -n; 2 says "best compression", 3 says Unix.
target.write(bytes([0x1F, 0x8B, 8, 0, 0, 0, 0, 0, 2, 3]))
with ThreadPoolExecutor(cores) as pool:
    pending: deque = deque()
    while block := source.read(BLOCK):
        checksum = zlib.crc32(block, checksum)
        length += len(block)
        pending.append(pool.submit(compress, block, before))
        before = block[-WINDOW:]
        if len(pending) > 2 * cores:
            target.write(pending.popleft().result())
    for block in pending:
        target.write(block.result())
# An empty final block closes the stream.
target.write(b"\x03\x00" + checksum.to_bytes(4, "little") + (length % 2**32).to_bytes(4, "little"))
