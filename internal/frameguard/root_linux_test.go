//go:build linux

package frameguard

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

const testInstallation = "d1f172e2-b35f-4071-81fc-ad16c9250259"
const testOwner = "0493bff5-f08c-49aa-add1-e356651c80e6"

func TestLifetimeWitnessExactInode(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, AnchorName), []byte(testInstallation+"\n"), 0400); err != nil {
		t.Fatal(err)
	}
	root, err := Open(dir, testInstallation)
	if err == ErrUnsupported {
		t.Skip("requires local ext4/XFS")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer closeGuardWitness(t, root)
	owner, err := root.Create(testOwner)
	if err != nil {
		t.Fatal(err)
	}
	dev, ino := owner.Device, owner.Inode
	if p, e := root.Probe(testOwner, root.Identity(), dev, ino); p != nil || e != nil {
		t.Fatalf("live owner reaped: %v %v", p, e)
	}
	if duplicate, e := root.Create(testOwner); duplicate != nil || e == nil {
		t.Fatal("owner ID reused")
	}
	if err := owner.Close(); err != nil {
		t.Fatal(err)
	}
	proof, err := root.Probe(testOwner, root.Identity(), dev, ino)
	if proof == nil || err != nil {
		t.Fatalf("no exact terminal proof: %v", err)
	}
	defer closeGuardWitness(t, proof)
	if err := os.Rename(filepath.Join(dir, testOwner), filepath.Join(dir, "detached")); err != nil {
		t.Fatal(err)
	}
	if _, err := root.Probe(testOwner, root.Identity(), dev, ino); err == nil {
		t.Fatal("missing inode accepted")
	}
	if err := os.WriteFile(filepath.Join(dir, testOwner), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := root.Probe(testOwner, root.Identity(), dev, ino); err == nil {
		t.Fatal("replacement inode accepted")
	}
	if err := os.Rename(filepath.Join(dir, AnchorName), filepath.Join(dir, "old-anchor")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, AnchorName), []byte(testInstallation+"\n"), 0400); err != nil {
		t.Fatal(err)
	}
	if err := root.Check(); err == nil {
		t.Fatal("replacement anchor accepted")
	}
}

func TestLifetimeWitnessSurvivesProcessPause(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, AnchorName), []byte(testInstallation+"\n"), 0400); err != nil {
		t.Fatal(err)
	}
	root, err := Open(dir, testInstallation)
	if err == ErrUnsupported {
		t.Skip("requires local ext4/XFS")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer closeGuardWitness(t, root)
	cmd := exec.Command(os.Args[0], "-test.run=^TestLifetimeWitnessChild$")
	cmd.Env = append(os.Environ(), "TIDING_FRAME_WITNESS_TEST="+dir)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	gone := false
	defer func() {
		if !gone {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()
	received := make(chan string, 1)
	go func() { line, _ := bufio.NewReader(stdout).ReadString('\n'); received <- line }()
	var dev, ino int64
	select {
	case line := <-received:
		if _, err := fmt.Sscanf(line, "witness %d %d", &dev, &ino); err != nil {
			t.Fatal(line, err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("child did not acquire its witness")
	}
	if err := cmd.Process.Signal(syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	if p, e := root.Probe(testOwner, root.Identity(), dev, ino); p != nil || e != nil {
		t.Fatalf("paused owner was incorrectly considered dead: %v %v", p, e)
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil {
		t.Fatal("expected killed process exit")
	}
	gone = true
	if p, e := root.Probe(testOwner, root.Identity(), dev, ino); p == nil || e != nil {
		t.Fatalf("killed owner did not yield exact proof: %v %v", p, e)
	} else {
		_ = p.Close()
	}
}

func TestLifetimeWitnessChild(t *testing.T) {
	dir := os.Getenv("TIDING_FRAME_WITNESS_TEST")
	if dir == "" {
		return
	}
	root, err := Open(dir, testInstallation)
	if err != nil {
		t.Fatal(err)
	}
	defer closeGuardWitness(t, root)
	owner, err := root.Create(testOwner)
	if err != nil {
		t.Fatal(err)
	}
	defer closeGuardWitness(t, owner)
	fmt.Printf("witness %d %d\n", owner.Device, owner.Inode)
	<-time.After(time.Minute)
}

func TestDiscardUnregisteredWitnessOnly(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, AnchorName), []byte(testInstallation+"\n"), 0400); err != nil {
		t.Fatal(err)
	}
	root, err := Open(dir, testInstallation)
	if err == ErrUnsupported {
		t.Skip("requires local ext4/XFS")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer closeGuardWitness(t, root)
	first, err := root.Create(testOwner)
	if err != nil {
		t.Fatal(err)
	}
	defer closeGuardWitness(t, first)
	if err := first.DiscardUnregistered(); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != AnchorName {
		t.Fatal(entries, err)
	}

	// Sealed active/ambiguous owners and read-only probe handles cannot use
	// the startup cleanup, even though they may know the matching hostname.
	const persisted = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	second, err := root.Create(persisted)
	if err != nil {
		t.Fatal(err)
	}
	second.Preserve()
	if err := second.DiscardUnregistered(); err != ErrIdentity {
		t.Fatal(err)
	}
	if err := second.Close(); err != nil {
		t.Fatal(err)
	}
	proof, err := root.Probe(persisted, root.Identity(), second.Device, second.Inode)
	if proof == nil || err != nil {
		t.Fatal(proof, err)
	}
	defer closeGuardWitness(t, proof)
	if err := proof.DiscardUnregistered(); err != ErrIdentity {
		t.Fatal(err)
	}

	const replaced = "11111111-2222-4333-8444-555555555555"
	third, err := root.Create(replaced)
	if err != nil {
		t.Fatal(err)
	}
	defer closeGuardWitness(t, third)
	// Replace only the UUID pathname, leaving the original live descriptor.
	if err := os.Rename(filepath.Join(dir, replaced), filepath.Join(dir, "detached")); err != nil {
		t.Fatal(err)
	}
	substitute := filepath.Join(dir, replaced)
	if err := os.WriteFile(substitute, []byte("replacement must survive"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := third.DiscardUnregistered(); err != ErrIdentity {
		t.Fatal(err)
	}
	intact := func() {
		t.Helper()
		got, err := os.ReadFile(substitute)
		if err != nil || string(got) != "replacement must survive" {
			t.Fatal(string(got), err)
		}
	}
	intact()
	// Simulate the narrower race: the replacement occurred after public
	// path validation, but before the atomic capture. The private captured
	// entry must be checked and restored instead of deleted.
	staging, err := os.MkdirTemp(dir, ".test-capture-")
	if err != nil {
		t.Fatal(err)
	}
	q, err := os.Open(staging)
	if err != nil {
		t.Fatal(err)
	}
	defer closeGuardWitness(t, q)
	if err := root.discardCapturedOwner(int(q.Fd()), replaced, stamp{third.Device, third.Inode}); !errors.Is(err, ErrIdentity) {
		t.Fatalf("capture accepted a replacement: %v", err)
	}
	intact()
	if captured, err := os.ReadDir(staging); err != nil || len(captured) != 0 {
		t.Fatal(captured, err)
	}
}

// Guard checks which require a definite descriptor release check it at that
// point. The final pass can already find those descriptors closed.
func closeGuardWitness(t *testing.T, resource interface{ Close() error }) {
	t.Helper()
	if err := resource.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
		t.Error(err)
	}
}
