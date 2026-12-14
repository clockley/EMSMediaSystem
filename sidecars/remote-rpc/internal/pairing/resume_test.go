package pairing

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

func TestResumeWindowRevocationAndScope(t *testing.T) {
	keyring.MockInit()
	defer keyring.MockRestore()
	dir := t.TempDir()
	store := NewResumeStore(dir, "https://a.example", "slot")
	now := time.Now()
	sess := &HostSession{SessionID: "session", Room: "room", HostPeerID: "desktop", secret: "test-host-secret"}
	if err := store.Save(sess, now); err != nil {
		t.Fatal(err)
	}
	assertRedacted(t, fmt.Sprintf("%v %+v %#v %#v", store, store, store, store.entry), sess.secret)
	if err := store.Block("phone"); err != nil {
		t.Fatal(err)
	}
	store.Contact(now.Add(5 * time.Minute))
	load := func(url, slot string, at time.Time) *HostSession {
		session, _ := NewResumeStore(dir, url, slot).Load(at)
		return session
	}
	session, blocked := NewResumeStore(dir, "https://a.example", "slot").Load(now.Add(14 * time.Minute))
	if session == nil || session.secret != sess.secret || !blocked["phone"] {
		t.Fatal("recent session or block missing")
	}
	if load("https://a.example", "slot", now.Add(15*time.Minute)) != nil ||
		load("https://other.example", "slot", now.Add(6*time.Minute)) != nil ||
		load("https://a.example", "new-slot", now.Add(6*time.Minute)) != nil {
		t.Fatal("resumed outside scope or window")
	}
	raw, err := os.ReadFile(store.path)
	if err != nil || bytes.Contains(raw, []byte(sess.secret)) || bytes.Contains(raw, []byte("phone")) {
		t.Fatal("unexpected plaintext checkpoint")
	}
	if err := os.WriteFile(store.path, bytes.Replace(raw, []byte("desktop"), []byte("another"), 1), 0600); err != nil {
		t.Fatal(err)
	}
	if load("https://a.example", "slot", now.Add(6*time.Minute)) != nil {
		t.Fatal("modified checkpoint accepted")
	}
	store.Forget()
	if _, err := keyring.Get(vaultService, store.account+":session"); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatal("credential survived turn off")
	}
}

func TestUnavailableVault(t *testing.T) {
	keyring.MockInitWithError(errors.New("unavailable"))
	defer keyring.MockRestore()
	store := NewResumeStore(t.TempDir(), "https://a.example", "slot")
	err := store.Save(&HostSession{SessionID: "session", secret: "test-secret"}, time.Now())
	if err == nil {
		t.Fatal("saved without vault")
	}
	if _, err := os.Stat(store.path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("created checkpoint without a vault")
	}
}

func TestRevocationRetiresCheckpointWhenVaultLocks(t *testing.T) {
	keyring.MockInit()
	t.Cleanup(keyring.MockRestore)
	store := NewResumeStore(t.TempDir(), "https://a.example", "slot")
	now := time.Now()
	if err := store.Save(&HostSession{SessionID: "session", secret: "test-secret"}, now); err != nil {
		t.Fatal(err)
	}
	keyring.MockInitWithError(errors.New("locked"))
	if err := store.Block("phone"); err != nil {
		t.Fatal(err)
	}
	store.Contact(now.Add(time.Minute))
	if store.Available() {
		t.Fatal("session still resumable")
	}
	if _, err := os.Stat(store.path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("retired checkpoint came back")
	}
}

func TestRetiredVaultEntryCleanedOnLaterEnable(t *testing.T) {
	keyring.MockInit()
	t.Cleanup(keyring.MockRestore)
	dir := t.TempDir()
	store := NewResumeStore(dir, "https://a.example", "first")
	now := time.Now()
	const id = "old-session"
	if err := store.Save(&HostSession{SessionID: id, secret: "test-host-secret"}, now); err != nil {
		t.Fatal(err)
	}
	// Simulate process exit between retiring the checkpoint and deleting its vault entry.
	if err := store.retire(); err != nil {
		t.Fatal(err)
	}
	user := store.account + ":" + id
	if _, err := keyring.Get(vaultService, user); err != nil {
		t.Fatal(err)
	}
	other := NewResumeStore(dir, "https://a.example", "another")
	if sess, _ := other.Load(now); sess != nil {
		t.Fatal("retired session restored")
	}
	if _, err := keyring.Get(vaultService, user); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatal("orphaned vault entry")
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 0 {
		t.Fatal("cleanup marker left behind")
	}
}
