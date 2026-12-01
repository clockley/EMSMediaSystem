package songimport

import (
	"archive/zip"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// Installed packages use demo.ewpck or a versioned name such as demo.v4.ewpck.
func IsEWDemoPack(path string) bool {
	name := strings.ToLower(filepath.Base(path))
	if name == "demo.ewpck" {
		return true
	}
	version, ok := strings.CutPrefix(name, "demo.v")
	if !ok {
		return false
	}
	version, ok = strings.CutSuffix(version, ".ewpck")
	return ok && version != "" && strings.Trim(version, "0123456789") == ""
}

func visitEWDemoPack(ctx context.Context, path string, visit func(EWRow)) error {
	archive, err := zip.OpenReader(path)
	if err != nil {
		return err
	}
	defer archive.Close()
	dir, err := os.MkdirTemp("", "ems-ew-demo-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	// Only materialize the two databases, using fixed destination names.
	for _, name := range []string{"Songs.db", "SongWords.db"} {
		if err := ctx.Err(); err != nil {
			return err
		}
		var member *zip.File
		for _, f := range archive.File {
			if strings.EqualFold(strings.ReplaceAll(f.Name, `\`, "/"), "Data/"+name) {
				if member != nil {
					return fmt.Errorf("duplicate demo database %s", name)
				}
				member = f
			}
		}
		if member == nil {
			return fmt.Errorf("demo package is missing Data/%s", name)
		}
		if err := copyDemoDB(member, filepath.Join(dir, name)); err != nil {
			return err
		}
	}
	return readEWDatabases(ctx, filepath.Join(dir, "Songs.db"), path, nil, 0, nil, visit)
}

func copyDemoDB(member *zip.File, path string) error {
	const maxDBSize = 256 << 20
	if member.UncompressedSize64 > maxDBSize {
		return fmt.Errorf("demo database too large: %s", member.Name)
	}
	src, err := member.Open()
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	n, err := io.Copy(dst, io.LimitReader(src, maxDBSize+1))
	closeErr := dst.Close()
	if err != nil {
		return err
	}
	if n > maxDBSize {
		return fmt.Errorf("demo database too large: %s", member.Name)
	}
	return closeErr
}
