//go:build !windows

package songimport

func fixedDriveRoots() []string {
	return nil
}

func isLocalFastPath(path string) bool {
	return true
}

func registryCandidatePaths() []string {
	return nil
}
