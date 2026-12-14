// The OS vault holds the host credential and local revocations. The signed
// profile checkpoint records session identity and the last successful host poll.
package pairing

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/zalando/go-keyring"
)

const resumeWindow = 10 * time.Minute
const vaultService = "EMS Media System Mobile Remote"

type checkpoint struct {
	SessionID   string
	HostPeerID  string
	Room        string
	LastContact time.Time
	MAC         string
}

type vaultEntry struct {
	Secret  string
	Blocked map[string]bool
}

type ResumeStore struct {
	mu            sync.Mutex
	path, account string
	record        checkpoint
	entry         vaultEntry
	disabled      bool
}

// Keep vault material out of diagnostic formatting, including %#v.
func (*ResumeStore) String() string     { return "ResumeStore{[REDACTED]}" }
func (s *ResumeStore) GoString() string { return s.String() }
func (vaultEntry) String() string       { return "vaultEntry{[REDACTED]}" }
func (v vaultEntry) GoString() string   { return v.String() }

func NewResumeStore(directory, apiURL, slot string) *ResumeStore {
	if directory == "" || slot == "" {
		return nil
	}
	account := fmt.Sprintf("%x", sha256.Sum256([]byte(directory+"\x00"+apiURL+"\x00"+slot)))
	retryVaultCleanup(directory)
	return &ResumeStore{path: filepath.Join(directory, "remote-"+account+".json"), account: account}
}

// Load only resumes a checkpoint written for this profile, endpoint and enable cycle.
func (s *ResumeStore) Load(now time.Time) (*HostSession, map[string]bool) {
	if s == nil {
		return nil, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return nil, nil
	}
	var r checkpoint
	if json.Unmarshal(raw, &r) != nil || r.SessionID == "" || now.Before(r.LastContact) || now.Sub(r.LastContact) >= resumeWindow {
		return nil, nil
	}
	encoded, err := keyring.Get(vaultService, s.account+":"+r.SessionID)
	var entry vaultEntry
	if err != nil || json.Unmarshal([]byte(encoded), &entry) != nil || entry.Secret == "" || !hmac.Equal([]byte(r.MAC), []byte(r.signature(entry.Secret))) {
		return nil, nil
	}
	s.record = r
	s.entry = entry
	blocked := make(map[string]bool, len(entry.Blocked))
	for id := range entry.Blocked {
		blocked[id] = true
	}
	return &HostSession{SessionID: r.SessionID, HostPeerID: r.HostPeerID, Room: r.Room, secret: entry.Secret}, blocked
}

func (s *ResumeStore) Save(sess *HostSession, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(s.path), 0700); err != nil {
		return err
	}
	s.disabled = false
	s.entry = vaultEntry{Secret: sess.secret}
	if sess.secret == "" {
		return fmt.Errorf("missing host credential")
	}
	// Publish the non-secret lookup information first so even a process exit
	// immediately after the vault write leaves a discoverable credential.
	s.record = checkpoint{SessionID: sess.SessionID, HostPeerID: sess.HostPeerID, Room: sess.Room, LastContact: now}
	if err := s.write(); err != nil {
		return err
	}
	if err := s.writeVault(sess.SessionID); err != nil {
		_ = s.retire()
		return err
	}
	return nil
}

func (s *ResumeStore) Contact(now time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.disabled || now.Sub(s.record.LastContact) < 15*time.Second {
		return
	}
	previous := s.record.LastContact
	s.record.LastContact = now
	if s.write() != nil {
		s.record.LastContact = previous
	}
}

func (s *ResumeStore) Block(peerID string) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.entry.Blocked == nil {
		s.entry.Blocked = make(map[string]bool)
	}
	s.entry.Blocked[peerID] = true
	if s.disabled {
		return nil
	}
	if err := s.writeVault(s.record.SessionID); err != nil {
		// A locked vault cannot record the block. Retire the entire checkpoint
		// before acknowledging, so the old approval cannot return on restart.
		if err := s.retire(); err != nil {
			return err
		}
		s.disabled = true
	}
	return nil
}

func (s *ResumeStore) Available() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.disabled
}

func (s *ResumeStore) writeVault(id string) error {
	raw, err := json.Marshal(s.entry)
	if err != nil {
		return err
	}
	return keyring.Set(vaultService, s.account+":"+id, string(raw))
}

func (r checkpoint) signature(secret string) string {
	r.MAC = ""
	data, _ := json.Marshal(r)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(data)
	return hex.EncodeToString(mac.Sum(nil))
}

func (s *ResumeStore) write() error {
	s.record.MAC = s.record.signature(s.entry.Secret)
	raw, err := json.Marshal(s.record)
	if err != nil {
		return err
	}
	// One writer owns this slot. Reclaim a partial write from a crashed
	// predecessor instead of accumulating randomly named temporary files.
	tempPath := s.path + ".tmp"
	if err := os.Remove(tempPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	tmp, err := os.OpenFile(tempPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(raw)
	if err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(tmp.Name(), s.path)
}

// Retiring the checkpoint disables resume atomically. Its name identifies
// exactly one vault entry, even if another enable cycle starts before cleanup.
func (s *ResumeStore) retire() error {
	_ = os.Remove(s.path + ".tmp")
	id := s.record.SessionID
	if id == "" {
		raw, err := os.ReadFile(s.path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		var r checkpoint
		if json.Unmarshal(raw, &r) != nil || r.SessionID == "" {
			return os.Remove(s.path)
		}
		id = r.SessionID
	}
	target := fmt.Sprintf("%s.%x.retired", s.path, sha256.Sum256([]byte(id)))
	if err := os.Rename(s.path, target); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func retryVaultCleanup(directory string) {
	entries, _ := os.ReadDir(directory)
	for _, file := range entries {
		name := file.Name()
		if !file.Type().IsRegular() || !strings.HasPrefix(name, "remote-") || !strings.HasSuffix(name, ".retired") {
			continue
		}
		account, digest, ok := strings.Cut(strings.TrimPrefix(name, "remote-"), ".json.")
		if !ok || len(account) != 64 {
			continue
		}
		if _, err := hex.DecodeString(account); err != nil {
			continue
		}
		path := filepath.Join(directory, name)
		raw, err := os.ReadFile(path)
		var r checkpoint
		if err != nil || json.Unmarshal(raw, &r) != nil || r.SessionID == "" ||
			digest != fmt.Sprintf("%x.retired", sha256.Sum256([]byte(r.SessionID))) {
			continue
		}
		err = keyring.Delete(vaultService, account+":"+r.SessionID)
		if err == nil || errors.Is(err, keyring.ErrNotFound) {
			_ = os.Remove(path)
		}
	}
}

func (s *ResumeStore) Forget() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.retire(); err != nil && s.record.SessionID != "" {
		_ = keyring.Delete(vaultService, s.account+":"+s.record.SessionID)
	}
	retryVaultCleanup(filepath.Dir(s.path))
	s.entry = vaultEntry{}
	s.record = checkpoint{}
	s.disabled = true
}
