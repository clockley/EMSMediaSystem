//go:build windows

package songimport

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func fixedDriveRoots() []string {
	mask, err := windows.GetLogicalDrives()
	if err != nil {
		return nil
	}
	var drives []string
	for i := range 26 {
		if mask&(1<<i) == 0 {
			continue
		}
		root := string([]byte{byte('A' + i), ':', '\\'})
		p, err := windows.UTF16PtrFromString(root)
		if err != nil {
			continue
		}
		if windows.GetDriveType(p) == windows.DRIVE_FIXED {
			drives = append(drives, root)
		}
	}
	return drives
}

func isLocalFastPath(path string) bool {
	if strings.HasPrefix(path, `\\`) || strings.HasPrefix(path, "//") {
		return false
	}
	vol := filepath.VolumeName(path)
	if len(vol) == 2 && vol[1] == ':' {
		p, err := windows.UTF16PtrFromString(vol + `\`)
		if err != nil {
			return false
		}
		return windows.GetDriveType(p) == windows.DRIVE_FIXED
	}
	return true
}

func registryCandidatePaths() []string {
	var paths []string
	seenKeys := 0
	const maxKeys = 256
	const maxDepth = 6

	var walk func(root registry.Key, subkey string, depth int)
	walk = func(root registry.Key, subkey string, depth int) {
		if depth > maxDepth || seenKeys >= maxKeys {
			return
		}
		k, err := registry.OpenKey(root, subkey, registry.QUERY_VALUE|registry.ENUMERATE_SUB_KEYS)
		if err != nil {
			return
		}
		defer k.Close()
		seenKeys++

		names, _ := k.ReadValueNames(-1)
		for _, name := range names {
			val, valType, err := k.GetStringValue(name)
			if err != nil {
				continue
			}
			if valType == registry.EXPAND_SZ {
				if expanded, expErr := registry.ExpandString(val); expErr == nil {
					val = expanded
				}
			}
			val = strings.Trim(strings.TrimSpace(val), `"`)
			if looksLikeWindowsPath(val) && isLocalFastPath(val) {
				paths = append(paths, os.ExpandEnv(val))
			}
		}

		subkeys, _ := k.ReadSubKeyNames(-1)
		for _, child := range subkeys {
			walk(root, subkey+`\`+child, depth+1)
		}
	}

	for _, hive := range []registry.Key{registry.CURRENT_USER, registry.LOCAL_MACHINE} {
		for _, base := range []string{`Software\Softouch`, `Software\WOW6432Node\Softouch`} {
			walk(hive, base, 0)
		}
	}
	return paths
}
