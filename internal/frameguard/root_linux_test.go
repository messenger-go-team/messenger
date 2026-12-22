//go:build linux

package frameguard

import (
	"bufio"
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
	defer root.Close()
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
	defer proof.Close()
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
	defer root.Close()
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
	defer root.Close()
	owner, err := root.Create(testOwner)
	if err != nil {
		t.Fatal(err)
	}
	defer owner.Close()
	fmt.Printf("witness %d %d\n", owner.Device, owner.Inode)
	<-time.After(time.Minute)
}
