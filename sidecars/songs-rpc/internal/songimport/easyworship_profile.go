package songimport

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// Windows profile descriptors also occur inside Wine prefixes. Resolve each
// component case-insensitively there, preserving Windows path semantics.
func ewChild(dir, name string) (string, error) {
	path := filepath.Join(dir, name)
	if _, err := os.Stat(path); err == nil {
		return path, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", err
	}
	for _, entry := range entries {
		if strings.EqualFold(entry.Name(), name) {
			return filepath.Join(dir, entry.Name()), nil
		}
	}
	return "", fmt.Errorf("missing %s in %s", name, dir)
}
func profileSongsPath(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	if info.Size() > 1<<20 {
		return "", fmt.Errorf("oversized EasyWorship profile")
	}
	scan := bufio.NewScanner(f)
	profile := false
	root := ""
	for scan.Scan() {
		line := strings.TrimSpace(strings.TrimPrefix(scan.Text(), "\ufeff"))
		if strings.HasPrefix(line, "[") {
			profile = strings.EqualFold(line, "[Profile]")
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if profile && ok && strings.EqualFold(strings.TrimSpace(key), "AppInstDataDir") {
			root = strings.TrimSpace(value)
			break
		}
	}
	if err = scan.Err(); err != nil {
		return "", err
	}
	if root == "" {
		return "", fmt.Errorf("profile has no AppInstDataDir")
	}
	root = strings.ReplaceAll(root, `\`, "/")
	if runtime.GOOS != "windows" && len(root) > 2 && root[1:3] == ":/" {
		prefix := filepath.Dir(path)
		for {
			if _, err = os.Stat(filepath.Join(prefix, "dosdevices")); err == nil {
				break
			}
			parent := filepath.Dir(prefix)
			if parent == prefix {
				return "", fmt.Errorf("cannot resolve %s outside its Wine prefix; select Songs.db directly", root)
			}
			prefix = parent
		}
		drive := filepath.Join(prefix, "dosdevices", strings.ToLower(root[:2]))
		for _, part := range strings.Split(root[3:], "/") {
			if part != "" {
				drive, err = ewChild(drive, part)
				if err != nil {
					return "", err
				}
			}
		}
		root = drive
	}
	if !filepath.IsAbs(root) {
		return "", fmt.Errorf("profile requires an absolute AppInstDataDir; select Songs.db directly")
	}
	return songsPathUnderRoot(root)
}

func songsPathUnderRoot(root string) (string, error) {
	var err error
	for _, prefix := range []string{"v6.1", ""} {
		dir := root
		for _, part := range []string{prefix, "Databases", "Data", "Songs.db"} {
			if part != "" {
				dir, err = ewChild(dir, part)
				if err != nil {
					break
				}
			}
		}
		if err == nil {
			return dir, nil
		}
	}
	return "", fmt.Errorf("could not locate Songs.db under %s; select the database directly", root)
}

// InstalledSongLibraries finds registered profiles (including custom data
// roots) and conventional public-document profiles without a descriptor.
func InstalledSongLibraries() []string {
	var programData, public string
	switch runtime.GOOS {
	case "windows":
		programData = os.Getenv("ProgramData")
		public = os.Getenv("PUBLIC")
	case "linux":
		prefix := os.Getenv("WINEPREFIX")
		if prefix == "" {
			home, err := os.UserHomeDir()
			if err != nil {
				return nil
			}
			prefix = filepath.Join(home, ".wine")
		}
		drive := filepath.Join(prefix, "drive_c")
		programData = filepath.Join(drive, "ProgramData")
		public = filepath.Join(drive, "users", "Public")
	default:
		return nil
	}
	return discoverSongLibraries(programData, public)
}

func discoverSongLibraries(programData, public string) []string {
	var result []string
	seen := map[string]bool{}
	add := func(path string) {
		real, err := filepath.EvalSymlinks(path)
		if err != nil {
			return
		}
		if !IsEWDemoPack(real) {
			if _, err = ewChild(filepath.Dir(real), "SongWords.db"); err != nil {
				return
			}
		}
		key := real
		if runtime.GOOS == "windows" {
			key = strings.ToLower(key)
		}
		if !seen[key] {
			seen[key] = true
			result = append(result, real)
		}
	}
	if programData != "" {
		vendor, _ := ewChild(programData, "Softouch")
		if vendor != "" {
			for _, product := range []string{"EasyWorship.v8", "EasyWorship.v7", "EasyWorship.v6.1", "EasyWorship"} {
				dir, err := ewChild(vendor, product)
				if err != nil {
					continue
				}
				if plugins, err := ewChild(dir, "Plugins"); err == nil {
					if packages, err := ewChild(plugins, "Packages"); err == nil {
						entries, _ := os.ReadDir(packages)
						for _, entry := range entries {
							if !entry.IsDir() && IsEWDemoPack(entry.Name()) {
								add(filepath.Join(packages, entry.Name()))
							}
						}
					}
				}
				dir, err = ewChild(dir, "Profiles")
				if err != nil {
					continue
				}
				entries, _ := os.ReadDir(dir)
				for _, entry := range entries {
					if strings.EqualFold(filepath.Ext(entry.Name()), ".ewp") {
						if path, err := profileSongsPath(filepath.Join(dir, entry.Name())); err == nil {
							add(path)
						}
					}
				}
			}
		}
	}
	if public != "" {
		root := public
		for _, name := range []string{"Documents", "Softouch", "EasyWorship"} {
			dir, err := ewChild(root, name)
			if err != nil {
				return result
			}
			root = dir
		}
		entries, _ := os.ReadDir(root)
		for _, entry := range entries {
			if path, err := songsPathUnderRoot(filepath.Join(root, entry.Name())); err == nil {
				add(path)
			}
		}
	}
	return result
}
