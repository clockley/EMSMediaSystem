"""Compare the compatibility probe's NDJSON output against a closed EW2009 library."""
import base64
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile


def records(path):
    table = path.read_bytes()
    memo = path.with_suffix(".MB").read_bytes()
    width, header = struct.unpack_from("<HH", table)
    block_size = table[5] * 1024
    fields = struct.unpack_from("<H", table, 33)[0]
    names = table[385 + 6 * fields:].split(b"\0", fields)[:fields]
    offsets = {}
    pos = 0
    for i, name in enumerate(names):
        size = table[121 + i * 2]
        offsets[name] = slice(pos, pos + size)
        pos += size
    assert pos == width
    block = struct.unpack_from("<H", table, 14)[0]
    seen = set()
    while block:
        assert block not in seen
        seen.add(block)
        start = header + (block - 1) * block_size
        block, _, used = struct.unpack_from("<HHh", table, start)
        for i in range(used // width + 1):
            pos = start + 6 + i * width
            row = table[pos:pos + width]
            rec_id = int.from_bytes(row[offsets[b"RecID"]], "big") ^ 0x80000000
            words = row[offsets[b"Words"]]
            locator, length = struct.unpack_from("<II", words, len(words) - 10)
            if locator:
                slot = locator & 255
                addr = locator & ~255
                kind = memo[addr]
                if kind == 2:
                    assert slot == 255
                    pos = addr + 9
                else:
                    assert kind == 3
                    pos = addr + memo[addr + 12 + slot * 5] * 16
                payload = memo[pos:pos + length]
                assert len(payload) == length
            else:
                kind = 0
                payload = words[:-10][:length]
            yield rec_id, row[offsets[b"Title"]].rstrip(b"\0"), kind, payload


def main():
    exe, path = sys.argv[1:]
    output = subprocess.check_output([exe, path])
    rows = [json.loads(line) for line in output.splitlines()]
    expected = list(records(Path(path)))
    assert len(rows) == len(expected)
    kinds = {}
    for record, (rec_id, title, kind, payload) in zip(rows, expected):
        assert record["RecID"] == rec_id, rec_id
        assert base64.b64decode(record["TitleBase64"]) == title, rec_id
        assert base64.b64decode(record["WordsBase64"]) == payload, rec_id
        kinds[kind] = kinds.get(kind, 0) + 1
    # Exercise cases missing from the installed demo on a separate, one-row table.
    with tempfile.TemporaryDirectory() as directory:
        fixture = Path(directory) / "Songs.DB"
        table = bytearray(Path(path).read_bytes())
        width, header = struct.unpack_from("<HH", table)
        first = struct.unpack_from("<H", table, 14)[0]
        block = header + (first - 1) * table[5] * 1024
        struct.pack_into("<I", table, 6, 1)
        struct.pack_into("<H", table, 16, first)
        struct.pack_into("<HHh", table, block, 0, 0, 0)
        n = struct.unpack_from("<H", table, 33)[0]
        names = table[385 + 6 * n:].split(b"\0", n)[:n]
        sizes = table[121:120 + 2 * n:2]
        assert sum(sizes) == width
        def field(name):
            index = names.index(name)
            start = block + 6 + sum(sizes[:index])
            return slice(start, start + sizes[index])
        title = field(b"Title")
        words = field(b"Words")
        # No companion in this directory. The original record has external lyrics.
        fixture.write_bytes(table)
        failed = subprocess.run([exe, str(fixture)], capture_output=True)
        assert failed.returncode and b"Missing memo file" in failed.stderr
        accent = b"Caf\xe9"
        lyric = br"{\rtf1 Inline memo}"
        table[title] = accent.ljust(title.stop - title.start, b"\0")
        table[words] = lyric.ljust(words.stop - words.start - 10, b"\0") + struct.pack("<IIH", 0, len(lyric), 0)
        fixture.write_bytes(table)
        inline = json.loads(subprocess.check_output([exe, str(fixture)]))
        assert base64.b64decode(inline["WordsBase64"]) == lyric
        assert base64.b64decode(inline["TitleBase64"]) == accent
    print(f"{len(rows)} records matched byte-for-byte. Memo types: {kinds}")


if __name__ == "__main__":
    main()
