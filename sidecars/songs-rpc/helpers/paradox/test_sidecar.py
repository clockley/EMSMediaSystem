"""Exercise installed discovery and manual import through the built Linux songs RPC."""
import base64
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile

from test_installed import records


def main():
    exe, source = sys.argv[1:]
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        library = root / "drive_c/users/Public/Documents/Softouch/EasyWorship/Legacy/Databases/Data"
        library.mkdir(parents=True)
        path = library / "Songs.DB"
        shutil.copyfile(source, path)
        shutil.copyfile(Path(source).with_suffix(".MB"), path.with_suffix(".MB"))
        expected = {i: data for i, _, _, data in records(path)}
        db = root / "ems.db"

        def start(prefix):
            return subprocess.Popen([exe, "-db", str(db)], stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, text=True,
                                    env={**os.environ, "WINEPREFIX": str(prefix)})

        def call(proc, method, params):
            proc.stdin.write(json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params)) + "\n")
            proc.stdin.flush()
            reply = json.loads(proc.stdout.readline())
            assert "result" in reply, reply
            return reply["result"]

        def stop(proc):
            proc.stdin.close()
            assert proc.wait(10) == 0

        proc = start(root / "empty-prefix")
        after = None
        seen = []
        while True:
            rows = call(proc, "songs.previewEasyWorship", [{"path": str(path), "after": after}]).get("rows", [])
            if not rows:
                break
            assert len(rows) <= 32 and all(row["action"] == "New" and row["cues"] for row in rows)
            ids = [int(row["rowId"]) for row in rows]
            seen.extend(ids)
            after = rows[-1]["rowId"]
            selection = {row["rowId"]: row["fingerprint"] for row in rows[::2]}
            batch = [{"path": str(path), "selected": selection}]
            result = call(proc, "songs.importEasyWorship", batch)
            assert len(result["imported"]) == len(selection) and not result.get("failed"), result
            assert call(proc, "songs.importEasyWorship", batch)["skipped"] == len(selection)
        assert seen == sorted(expected)
        stop(proc)

        for _ in range(2):
            proc = start(root)
            assert json.loads(proc.stdout.readline())["method"] == "songs.installedImportFinished"
            folders = call(proc, "songs.folders.list", [])
            assert any(f["name"] == "EasyWorship Songs" for f in folders), folders
            stop(proc)
            with sqlite3.connect(db) as conn:
                rows = list(conn.execute("select canonical_json, original_import_json from songs join installed_ew_songs on id=song_id"))
                assert len(rows) == len(expected)
                for song, baseline in rows:
                    metadata = json.loads(song)["metadata"]["extra"]["easyworship"]
                    assert base64.b64decode(json.loads(baseline)["rtfBase64"]) == expected[int(metadata["rowId"])]
        print(f"{len(seen)} songs previewed and discovered. Selected imports, retries, folder membership and original RTF verified.")


if __name__ == "__main__":
    main()
