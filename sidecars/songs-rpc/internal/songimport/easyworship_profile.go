package songimport

import (
	"bufio"
	"cmp"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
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

// ewChildren returns every entry in dir matching name case-insensitively so
// case-variant directories (for example EasyWorship and Easyworship under Wine)
// are all visited instead of stopping at the first spelling.
func ewChildren(dir, name string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			cand := filepath.Join(dir, name)
			if _, statErr := os.Stat(cand); statErr == nil {
				return []string{cand}
			}
		}
		return nil
	}
	var matches []string
	for _, entry := range entries {
		if strings.EqualFold(entry.Name(), name) {
			matches = append(matches, filepath.Join(dir, entry.Name()))
		}
	}
	slices.Sort(matches)
	return matches
}

func ewPathMatches(root string, parts ...string) []string {
	current := []string{root}
	for _, part := range parts {
		if part == "" {
			continue
		}
		var next []string
		for _, dir := range current {
			next = append(next, ewChildren(dir, part)...)
		}
		if len(next) == 0 {
			return nil
		}
		current = next
	}
	return current
}

func ewVersionRank(name string) int {
	lower := strings.ToLower(name)
	switch {
	case strings.Contains(lower, ".v8") || strings.HasSuffix(lower, " 8"):
		return 0
	case strings.Contains(lower, ".v7") || strings.HasSuffix(lower, " 7"):
		return 1
	case strings.Contains(lower, ".v6.1") || strings.HasSuffix(lower, " 6.1"):
		return 2
	case strings.Contains(lower, ".v6") || strings.HasSuffix(lower, " 6"):
		return 3
	case strings.Contains(lower, "2009"):
		return 4
	case strings.Contains(lower, "2007"):
		return 5
	case strings.Contains(lower, "2006"):
		return 6
	case lower == "easyworship":
		return 7
	default:
		return 8
	}
}

// LibraryVersionLabel derives a product label such as "EasyWorship 2009" or
// "EasyWorship 6.1" from a discovered Songs database path so imports can be
// grouped per generation. Returns "" when no version can be determined.
func LibraryVersionLabel(path string) string {
	product, vdir := "", ""
	for _, comp := range strings.Split(filepath.ToSlash(path), "/") {
		if v := ewProductVersion(comp); v != "" {
			product = v
		} else if v := ewDataDirVersion(comp); v != "" {
			vdir = v
		}
	}
	version := product
	if version == "" {
		version = vdir
	}
	if version == "" {
		// Paradox-era layouts (2006/2007/2009) are indistinguishable by path
		// alone; 2009 was the final Paradox generation.
		if paradox, err := ewParadox(path); err == nil && paradox {
			version = "2009"
		}
	}
	if version == "" {
		return ""
	}
	return "EasyWorship " + version
}

// LibraryProfileLabel extends LibraryVersionLabel with the profile directory
// name, for example "EasyWorship 2009 (Default_1_2)", so coexisting profiles
// of the same generation (including stale copies EasyWorship leaves behind
// after a rebuild or import) land in separate virtual folders instead of
// mixing duplicates. Falls back to the bare version label when the layout has
// no profile directory (e.g. EW 2006 directly under its product folder).
func LibraryProfileLabel(path string) string {
	version := LibraryVersionLabel(path)
	if version == "" {
		return ""
	}
	profile := ""
	comps := strings.Split(filepath.ToSlash(path), "/")
	for i, comp := range comps {
		if !strings.EqualFold(comp, "Databases") {
			continue
		}
		for j := i - 1; j >= 0; j-- {
			name := comps[j]
			if name == "" || ewDataDirVersion(name) != "" {
				continue
			}
			lower := strings.ToLower(name)
			if !strings.HasPrefix(lower, "easyworship") && lower != "softouch" {
				profile = name
			}
			break
		}
		break
	}
	if profile == "" {
		return version
	}
	return version + " (" + profile + ")"
}

// LibrarySignature fingerprints a library's on-disk state (sizes and
// modification times of the database and its companion files) so a watcher
// can cheaply detect new or modified songs. Returns "" when unreadable.
func LibrarySignature(path string) string {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return ""
	}
	sig := fmt.Sprintf("%d:%d", info.Size(), info.ModTime().UnixNano())
	if IsEWDemoPack(path) {
		return sig
	}
	// Companions in the same directory (SongWords.db, Paradox memo blobs,
	// SQLite WAL/journal files) all share the "Song" name prefix.
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil {
		return sig
	}
	var parts []string
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasPrefix(strings.ToLower(name), "song") {
			continue
		}
		fi, err := entry.Info()
		if err != nil {
			continue
		}
		parts = append(parts, fmt.Sprintf("%s:%d:%d", strings.ToLower(name), fi.Size(), fi.ModTime().UnixNano()))
	}
	slices.Sort(parts)
	return sig + "|" + strings.Join(parts, "|")
}

// ewProductVersion extracts the version suffix from a product directory name
// such as "EasyWorship.v7", "EasyWorship 2009", or "easyworship.v6.1".
func ewProductVersion(name string) string {
	lower := strings.ToLower(name)
	if !strings.HasPrefix(lower, "easyworship") {
		return ""
	}
	rest := strings.Trim(strings.TrimPrefix(lower, "easyworship"), " ._-")
	rest = strings.TrimPrefix(rest, "v")
	for _, v := range []string{"2009", "2007", "2006", "6.1", "8", "7", "6"} {
		if strings.HasPrefix(rest, v) {
			return v
		}
	}
	return ""
}

// ewDataDirVersion matches per-generation data subfolders inside a profile
// root, for example "v6.1" in Default/v6.1/Databases/Data.
func ewDataDirVersion(name string) string {
	lower := strings.ToLower(name)
	if len(lower) < 2 || lower[0] != 'v' || lower[1] < '0' || lower[1] > '9' {
		return ""
	}
	v := lower[1:]
	for _, r := range v {
		if (r < '0' || r > '9') && r != '.' {
			return ""
		}
	}
	return v
}

// ewProductDirs returns all EasyWorship* directories under a parent (typically
// Softouch or a drive root), ordered from newest generation to oldest.
func ewProductDirs(parent string) []string {
	entries, err := os.ReadDir(parent)
	if err != nil {
		return nil
	}
	var dirs []string
	for _, entry := range entries {
		if !ewIsDir(parent, entry) {
			continue
		}
		lower := strings.ToLower(entry.Name())
		if strings.HasPrefix(lower, "easyworship") {
			dirs = append(dirs, filepath.Join(parent, entry.Name()))
		}
	}
	slices.SortFunc(dirs, func(a, b string) int {
		ra, rb := ewVersionRank(filepath.Base(a)), ewVersionRank(filepath.Base(b))
		if ra != rb {
			return cmp.Compare(ra, rb)
		}
		return cmp.Compare(a, b)
	})
	return dirs
}

func ewIsDir(parent string, entry os.DirEntry) bool {
	if entry.IsDir() {
		return true
	}
	if entry.Type()&os.ModeSymlink != 0 {
		if info, err := os.Stat(filepath.Join(parent, entry.Name())); err == nil && info.IsDir() {
			return true
		}
	}
	return false
}

func looksLikeWindowsPath(s string) bool {
	if len(s) >= 3 && ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z')) && s[1] == ':' && (s[2] == '\\' || s[2] == '/') {
		return true
	}
	return strings.HasPrefix(s, "/") || strings.HasPrefix(s, `\\`)
}

func findWinePrefix(contextPath string) string {
	prefix := contextPath
	if info, err := os.Stat(prefix); err == nil && !info.IsDir() {
		prefix = filepath.Dir(prefix)
	}
	for {
		if _, err := os.Stat(filepath.Join(prefix, "dosdevices")); err == nil {
			return prefix
		}
		if _, err := os.Stat(filepath.Join(prefix, "drive_c")); err == nil {
			return prefix
		}
		parent := filepath.Dir(prefix)
		if parent == prefix {
			return ""
		}
		prefix = parent
	}
}

func resolveProfileTargetPath(contextPath, raw string) (string, error) {
	root := strings.Trim(strings.TrimSpace(raw), `"`)
	if root == "" {
		return "", fmt.Errorf("empty profile path")
	}
	root = strings.ReplaceAll(root, `\`, "/")
	if runtime.GOOS != "windows" && len(root) > 2 && root[1:3] == ":/" {
		prefix := findWinePrefix(contextPath)
		if prefix == "" {
			return "", fmt.Errorf("cannot resolve %s outside its Wine prefix; select Songs.db directly", root)
		}
		drive := filepath.Join(prefix, "dosdevices", strings.ToLower(root[:2]))
		if _, err := os.Stat(drive); err != nil && strings.EqualFold(root[:2], "c:") {
			drive = filepath.Join(prefix, "drive_c")
		}
		var err error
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
	return filepath.Clean(root), nil
}

func parseProfileRoot(path string) (string, error) {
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
	rawRoot := ""
	for scan.Scan() {
		line := strings.TrimSpace(strings.TrimPrefix(scan.Text(), "\ufeff"))
		if strings.HasPrefix(line, "[") {
			profile = strings.EqualFold(line, "[Profile]")
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if profile && ok && strings.EqualFold(strings.TrimSpace(key), "AppInstDataDir") {
			rawRoot = strings.TrimSpace(value)
			break
		}
	}
	if err = scan.Err(); err != nil {
		return "", err
	}
	if rawRoot == "" {
		return "", fmt.Errorf("profile has no AppInstDataDir")
	}
	return resolveProfileTargetPath(path, rawRoot)
}

func profileSongsPaths(path string) ([]string, error) {
	root, err := parseProfileRoot(path)
	if err != nil {
		return nil, err
	}
	paths := songsPathsUnderRoot(root)
	if len(paths) == 0 {
		return nil, fmt.Errorf("could not locate Songs.db under %s; select the database directly", root)
	}
	return paths, nil
}

func profileSongsPath(path string) (string, error) {
	candidates, err := profileSongsPaths(path)
	if err != nil {
		return "", err
	}
	var valid []string
	for _, cand := range candidates {
		if real, evalErr := filepath.EvalSymlinks(cand); evalErr == nil && isValidEWSongsDB(real) {
			valid = append(valid, cand)
		}
	}
	if len(valid) == 0 {
		return candidates[0], nil
	}
	// When a modern install created an empty v6.1 Songs.db beside a populated
	// legacy Databases/Data/Songs.DB in the same profile root, prefer the
	// populated database on single-descriptor manual open.
	for _, cand := range valid {
		if ewDatabaseHasRows(cand) {
			return cand, nil
		}
	}
	return valid[0], nil
}

// songsPathsUnderRoot returns every modern (v6.1 / v*) and legacy
// (Databases/Data) Songs.db / Songs.DB under root so coexisting generations in
// the same profile folder are all discovered.
func songsPathsUnderRoot(root string) []string {
	info, err := os.Stat(root)
	if err != nil {
		return nil
	}
	if !info.IsDir() {
		if strings.EqualFold(filepath.Base(root), "Songs.db") {
			return []string{root}
		}
		return nil
	}

	var found []string
	seen := map[string]bool{}
	appendUnique := func(paths ...string) {
		for _, p := range paths {
			key := p
			if runtime.GOOS == "windows" {
				key = strings.ToLower(key)
			}
			if !seen[key] {
				seen[key] = true
				found = append(found, p)
			}
		}
	}

	// 1. Standard modern v6.1 subfolder (EW 6.1, 7, 8).
	appendUnique(ewPathMatches(root, "v6.1", "Databases", "Data", "Songs.db")...)

	// 2. Any other versioned v<digit>* subfolders (e.g. v6, v7, v8).
	if entries, readErr := os.ReadDir(root); readErr == nil {
		var versionDirs []string
		for _, entry := range entries {
			name := entry.Name()
			if ewIsDir(root, entry) && len(name) >= 2 && (name[0] == 'v' || name[0] == 'V') && name[1] >= '0' && name[1] <= '9' && !strings.EqualFold(name, "v6.1") {
				versionDirs = append(versionDirs, filepath.Join(root, name))
			}
		}
		slices.SortFunc(versionDirs, func(a, b string) int { return cmp.Compare(b, a) })
		for _, vdir := range versionDirs {
			appendUnique(ewPathMatches(vdir, "Databases", "Data", "Songs.db")...)
		}
	}

	// 3. Unversioned profile layout (EW 2006 / 2007 / 2009 Paradox & early EW6).
	appendUnique(ewPathMatches(root, "Databases", "Data", "Songs.db")...)

	// 4. Direct Databases or Data roots (from custom registry DataDir settings).
	appendUnique(ewPathMatches(root, "Data", "Songs.db")...)
	appendUnique(ewChildren(root, "Songs.db")...)

	return found
}

func songsPathUnderRoot(root string) (string, error) {
	paths := songsPathsUnderRoot(root)
	if len(paths) == 0 {
		return "", fmt.Errorf("could not locate Songs.db under %s; select the database directly", root)
	}
	return paths[0], nil
}

func isValidEWSongsDB(path string) bool {
	paradox, err := ewParadox(path)
	if err != nil {
		return false
	}
	if !paradox {
		if _, err := ewChild(filepath.Dir(path), "SongWords.db"); err != nil {
			return false
		}
	}
	return true
}

func ewDatabaseHasRows(path string) bool {
	paradox, err := ewParadox(path)
	if err != nil {
		return false
	}
	if paradox {
		f, err := os.Open(path)
		if err != nil {
			return false
		}
		defer f.Close()
		var hdr [10]byte
		if _, err := io.ReadFull(f, hdr[:]); err != nil {
			return false
		}
		return int32(binary.LittleEndian.Uint32(hdr[6:10])) > 0
	}
	db, err := sql.Open("sqlite", ewURI(path))
	if err != nil {
		return false
	}
	defer db.Close()
	var has bool
	if err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM song LIMIT 1)").Scan(&has); err != nil {
		return false
	}
	return has
}

type ewDiscoveryConfig struct {
	appDataRoots []string
	docRoots     []string
	programRoots []string
	driveRoots   []string
	winePrefixes []string
	extraPaths   []string
}

// InstalledSongLibraries finds all EasyWorship song databases (modern SQLite,
// legacy Paradox, and bundled demo packs) across multiple coexisting versions,
// profiles, user folders, fixed drives, registry keys, and Wine prefixes.
func InstalledSongLibraries() []string {
	var cfg ewDiscoveryConfig
	switch runtime.GOOS {
	case "windows":
		for _, env := range []string{"ProgramData", "ALLUSERSPROFILE", "APPDATA", "LOCALAPPDATA"} {
			if v := os.Getenv(env); v != "" && isLocalFastPath(v) {
				cfg.appDataRoots = append(cfg.appDataRoots, v)
			}
		}
		if localApp := os.Getenv("LOCALAPPDATA"); localApp != "" && isLocalFastPath(localApp) {
			cfg.addVirtualStoreRoots(localApp)
		}
		if pub := os.Getenv("PUBLIC"); pub != "" && isLocalFastPath(pub) {
			cfg.addPublicDocVariants(pub)
		}
		if user := os.Getenv("USERPROFILE"); user != "" && isLocalFastPath(user) {
			cfg.addUserDirRoots(user)
		}
		for _, env := range []string{"ProgramFiles(x86)", "ProgramFiles", "ProgramW6432"} {
			if v := os.Getenv(env); v != "" && isLocalFastPath(v) {
				cfg.programRoots = append(cfg.programRoots, v)
			}
		}
		drives := fixedDriveRoots()
		cfg.driveRoots = append(cfg.driveRoots, drives...)
		for _, drive := range drives {
			cfg.addWindowsDriveUsers(drive)
		}
		cfg.extraPaths = append(cfg.extraPaths, registryCandidatePaths()...)

	case "linux":
		if explicit := os.Getenv("WINEPREFIX"); explicit != "" {
			cfg.addWinePrefix(explicit)
		} else if home, err := os.UserHomeDir(); err == nil && home != "" {
			cfg.addWinePrefix(filepath.Join(home, ".wine"))
			for _, container := range []string{
				filepath.Join(home, ".local", "share", "wineprefixes"),
				filepath.Join(home, ".var", "app", "com.usebottles.bottles", "data", "bottles", "bottles"),
			} {
				if entries, readErr := os.ReadDir(container); readErr == nil {
					for _, entry := range entries {
						if ewIsDir(container, entry) {
							cfg.addWinePrefix(filepath.Join(container, entry.Name()))
						}
					}
				}
			}
			cfg.docRoots = append(cfg.docRoots, filepath.Join(home, "Documents"))
		}
	default:
		return nil
	}
	return discoverAllSongLibraries(cfg)
}

func (cfg *ewDiscoveryConfig) addPublicDocVariants(pub string) {
	for _, sub := range []string{"Documents", "Public Documents", "Shared Documents", ""} {
		if sub == "" {
			cfg.docRoots = append(cfg.docRoots, pub)
		} else {
			cfg.docRoots = append(cfg.docRoots, ewChildren(pub, sub)...)
		}
	}
	cfg.appDataRoots = append(cfg.appDataRoots, ewChildren(pub, "Application Data")...)
}

func (cfg *ewDiscoveryConfig) addVirtualStoreRoots(localAppData string) {
	for _, vs := range ewChildren(localAppData, "VirtualStore") {
		for _, sub := range []string{"Program Files (x86)", "Program Files", "ProgramData"} {
			cfg.programRoots = append(cfg.programRoots, ewChildren(vs, sub)...)
		}
	}
}

func (cfg *ewDiscoveryConfig) addUserDirRoots(userDir string) {
	for _, sub := range []string{"Documents", "My Documents"} {
		cfg.docRoots = append(cfg.docRoots, ewChildren(userDir, sub)...)
	}
	for _, od := range ewChildren(userDir, "OneDrive") {
		cfg.docRoots = append(cfg.docRoots, ewChildren(od, "Documents")...)
	}
	for _, appData := range ewChildren(userDir, "AppData") {
		cfg.appDataRoots = append(cfg.appDataRoots, ewChildren(appData, "Roaming")...)
		for _, local := range ewChildren(appData, "Local") {
			cfg.appDataRoots = append(cfg.appDataRoots, local)
			cfg.addVirtualStoreRoots(local)
		}
	}
	cfg.appDataRoots = append(cfg.appDataRoots, ewChildren(userDir, "Application Data")...)
	for _, ls := range ewChildren(userDir, "Local Settings") {
		cfg.appDataRoots = append(cfg.appDataRoots, ewChildren(ls, "Application Data")...)
	}
}

func (cfg *ewDiscoveryConfig) addWindowsDriveUsers(driveRoot string) {
	for _, usersDir := range ewChildren(driveRoot, "Users") {
		entries, err := os.ReadDir(usersDir)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !ewIsDir(usersDir, entry) {
				continue
			}
			uPath := filepath.Join(usersDir, entry.Name())
			if strings.EqualFold(entry.Name(), "Public") {
				cfg.addPublicDocVariants(uPath)
			} else if !strings.EqualFold(entry.Name(), "Default") && !strings.EqualFold(entry.Name(), "Default User") && !strings.EqualFold(entry.Name(), "All Users") {
				cfg.addUserDirRoots(uPath)
			}
		}
	}
	for _, docSettings := range ewChildren(driveRoot, "Documents and Settings") {
		for _, allUsers := range ewChildren(docSettings, "All Users") {
			cfg.addPublicDocVariants(allUsers)
		}
	}
}

func (cfg *ewDiscoveryConfig) addWinePrefix(prefix string) {
	driveC := filepath.Join(prefix, "drive_c")
	info, err := os.Stat(driveC)
	if err != nil || !info.IsDir() {
		return
	}
	cfg.winePrefixes = append(cfg.winePrefixes, prefix)
	cfg.appDataRoots = append(cfg.appDataRoots, ewChildren(driveC, "ProgramData")...)
	cfg.addWindowsDriveUsers(driveC)
	for _, pf := range []string{"Program Files (x86)", "Program Files"} {
		cfg.programRoots = append(cfg.programRoots, ewChildren(driveC, pf)...)
	}
	cfg.driveRoots = append(cfg.driveRoots, driveC)
	if dosEntries, readErr := os.ReadDir(filepath.Join(prefix, "dosdevices")); readErr == nil {
		for _, entry := range dosEntries {
			name := strings.ToLower(entry.Name())
			if len(name) == 2 && name[0] >= 'a' && name[0] <= 'y' && name[1] == ':' && name != "c:" {
				target := filepath.Join(prefix, "dosdevices", entry.Name())
				if real, evalErr := filepath.EvalSymlinks(target); evalErr == nil {
					if st, stErr := os.Stat(real); stErr == nil && st.IsDir() {
						cfg.driveRoots = append(cfg.driveRoots, real)
					}
				}
			}
		}
	}
}

func discoverSongLibraries(programData, public string) []string {
	var cfg ewDiscoveryConfig
	if programData != "" {
		cfg.appDataRoots = append(cfg.appDataRoots, programData)
	}
	if public != "" {
		cfg.addPublicDocVariants(public)
	}
	return discoverAllSongLibraries(cfg)
}

func discoverAllSongLibraries(cfg ewDiscoveryConfig) []string {
	var result []string
	seen := map[string]bool{}
	visitedDirs := map[string]bool{}

	normKey := func(p string) string {
		if runtime.GOOS == "windows" {
			return strings.ToLower(p)
		}
		return p
	}

	add := func(path string) {
		real, err := filepath.EvalSymlinks(path)
		if err != nil {
			return
		}
		if !IsEWDemoPack(real) && !isValidEWSongsDB(real) {
			return
		}
		key := normKey(real)
		if !seen[key] {
			seen[key] = true
			result = append(result, real)
		}
	}

	addRootCandidates := func(root string) {
		for _, dbPath := range songsPathsUnderRoot(root) {
			add(dbPath)
		}
	}

	scanEWP := func(ewpPath string) {
		if paths, err := profileSongsPaths(ewpPath); err == nil {
			for _, p := range paths {
				add(p)
			}
		}
	}

	scanProfilesDir := func(profilesDir string) {
		entries, err := os.ReadDir(profilesDir)
		if err != nil {
			return
		}
		for _, entry := range entries {
			full := filepath.Join(profilesDir, entry.Name())
			if ewIsDir(profilesDir, entry) {
				subEntries, _ := os.ReadDir(full)
				for _, sub := range subEntries {
					if !sub.IsDir() && strings.EqualFold(filepath.Ext(sub.Name()), ".ewp") {
						scanEWP(filepath.Join(full, sub.Name()))
					}
				}
			} else if strings.EqualFold(filepath.Ext(entry.Name()), ".ewp") {
				scanEWP(full)
			}
		}
	}

	scanIniFile := func(iniPath, productDir string) {
		for _, target := range parseIniCandidatePaths(iniPath, productDir) {
			if strings.EqualFold(filepath.Ext(target), ".ewp") {
				scanEWP(target)
			} else {
				addRootCandidates(target)
			}
		}
	}

	scanProductDir := func(productDir string) {
		if real, err := filepath.EvalSymlinks(productDir); err == nil {
			k := normKey(real)
			if visitedDirs[k] {
				return
			}
			visitedDirs[k] = true
		}

		// 1. Demo packs under Plugins/Packages (EW 6, 7, 8).
		for _, plugins := range ewChildren(productDir, "Plugins") {
			for _, packages := range ewChildren(plugins, "Packages") {
				entries, _ := os.ReadDir(packages)
				for _, entry := range entries {
					if !entry.IsDir() && IsEWDemoPack(entry.Name()) {
						add(filepath.Join(packages, entry.Name()))
					}
				}
			}
		}

		// 2. Registered .ewp profile descriptors under Profiles/.
		for _, profiles := range ewChildren(productDir, "Profiles") {
			scanProfilesDir(profiles)
		}

		// 3. Settings/*.ini and top-level *.ini/.ewp files.
		for _, settings := range ewChildren(productDir, "Settings") {
			entries, _ := os.ReadDir(settings)
			for _, entry := range entries {
				if !entry.IsDir() && strings.EqualFold(filepath.Ext(entry.Name()), ".ini") {
					scanIniFile(filepath.Join(settings, entry.Name()), productDir)
				}
			}
		}

		// 4. Direct Databases/Data (e.g. EW 2006 under Program Files or portable root)
		// and profile subdirectories (e.g. Default, Default_1, Youth, Choir).
		addRootCandidates(productDir)
		entries, err := os.ReadDir(productDir)
		if err != nil {
			return
		}
		for _, entry := range entries {
			name := entry.Name()
			full := filepath.Join(productDir, name)
			if !ewIsDir(productDir, entry) {
				ext := filepath.Ext(name)
				if strings.EqualFold(ext, ".ewp") {
					scanEWP(full)
				} else if strings.EqualFold(ext, ".ini") {
					scanIniFile(full, productDir)
				}
				continue
			}
			switch strings.ToLower(name) {
			case "plugins", "profiles", "settings", "logs", "temp", "cache", "resources", "options":
				continue
			}
			addRootCandidates(full)
		}
	}

	scanSoftouchContainer := func(baseDir string) {
		for _, vendor := range ewChildren(baseDir, "Softouch") {
			for _, productDir := range ewProductDirs(vendor) {
				scanProductDir(productDir)
			}
		}
	}

	for _, root := range cfg.appDataRoots {
		scanSoftouchContainer(root)
	}
	for _, root := range cfg.docRoots {
		scanSoftouchContainer(root)
	}
	for _, root := range cfg.programRoots {
		scanSoftouchContainer(root)
	}
	for _, drive := range cfg.driveRoots {
		scanSoftouchContainer(drive)
		for _, productDir := range ewProductDirs(drive) {
			scanProductDir(productDir)
		}
	}

	extraPaths := append([]string(nil), cfg.extraPaths...)
	for _, prefix := range cfg.winePrefixes {
		extraPaths = append(extraPaths, wineRegistryCandidatePaths(prefix)...)
	}
	for _, cand := range extraPaths {
		if strings.EqualFold(filepath.Ext(cand), ".ewp") {
			scanEWP(cand)
			continue
		}
		addRootCandidates(cand)
		if strings.HasPrefix(strings.ToLower(filepath.Base(cand)), "easyworship") {
			scanProductDir(cand)
		}
	}

	return result
}

func parseIniCandidatePaths(iniPath, productDir string) []string {
	f, err := os.Open(iniPath)
	if err != nil {
		return nil
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() > 1<<20 {
		return nil
	}
	var out []string
	scan := bufio.NewScanner(f)
	for scan.Scan() {
		line := strings.TrimSpace(strings.TrimPrefix(scan.Text(), "\ufeff"))
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "[") {
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.ToLower(strings.TrimSpace(key))
		val = strings.Trim(strings.TrimSpace(val), `"`)
		if val == "" {
			continue
		}
		if strings.EqualFold(filepath.Ext(val), ".ewp") {
			if looksLikeWindowsPath(val) {
				if resolved, resErr := resolveProfileTargetPath(iniPath, val); resErr == nil {
					out = append(out, resolved)
				}
			} else if !strings.ContainsAny(val, `/\`) {
				for _, profDir := range ewChildren(productDir, "Profiles") {
					out = append(out, ewChildren(profDir, val)...)
				}
			}
			continue
		}
		switch key {
		case "appinstdatadir", "datadir", "rootdir", "rootdirectory", "datadirectory", "databasedir", "profiledir", "instancedatadirectory":
			if looksLikeWindowsPath(val) && isLocalFastPath(val) {
				if resolved, resErr := resolveProfileTargetPath(iniPath, val); resErr == nil {
					out = append(out, resolved)
				}
			}
		}
	}
	return out
}

func wineRegistryCandidatePaths(prefix string) []string {
	const maxRegBytes = 16 << 20
	var out []string
	for _, regName := range []string{"user.reg", "system.reg"} {
		regPath := filepath.Join(prefix, regName)
		f, err := os.Open(regPath)
		if err != nil {
			continue
		}
		info, err := f.Stat()
		if err != nil || info.Size() > maxRegBytes {
			f.Close()
			continue
		}
		scan := bufio.NewScanner(io.LimitReader(f, maxRegBytes))
		scan.Buffer(make([]byte, 4096), 256<<10)
		inSoftouch := false
		for scan.Scan() {
			line := strings.TrimSpace(scan.Text())
			if strings.HasPrefix(line, "[") {
				lower := strings.ToLower(line)
				inSoftouch = strings.HasPrefix(lower, `[software\\softouch`) || strings.HasPrefix(lower, `[software\\wow6432node\\softouch`)
				continue
			}
			if !inSoftouch || !strings.HasPrefix(line, `"`) {
				continue
			}
			_, rawVal, ok := strings.Cut(line, "=")
			if !ok {
				continue
			}
			rawVal = strings.TrimSpace(rawVal)
			if !strings.HasPrefix(rawVal, `"`) || !strings.HasSuffix(rawVal, `"`) || len(rawVal) < 2 {
				continue
			}
			val := unescapeWineRegString(rawVal[1 : len(rawVal)-1])
			if looksLikeWindowsPath(val) {
				if resolved, resErr := resolveProfileTargetPath(regPath, val); resErr == nil {
					out = append(out, resolved)
				}
			}
		}
		f.Close()
	}
	return out
}

func unescapeWineRegString(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			i++
			switch s[i] {
			case '\\', '"':
				b.WriteByte(s[i])
			default:
				b.WriteByte('\\')
				b.WriteByte(s[i])
			}
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}
