package attachments

import "testing"

func TestFitsFreeBlocks(t *testing.T) {
	for _, tt := range []struct {
		name                                      string
		free, block, minFree, reserved, candidate uint64
		want                                      bool
	}{
		{"exact fit", 2, 4096, 4096, 0, 1, true},
		{"already reserved", 2, 4096, 4096, 1, 1, false},
		{"round up minimum", 2, 4096, 4097, 0, 1, false},
		{"round up candidate", 2, 4096, 4096, 0, 4097, false},
		{"free below minimum", 1, 4096, 8192, 0, 1, false},
		{"maximum candidate", 1, 4096, 0, 0, ^uint64(0), false},
		{"maximum free blocks", ^uint64(0), 4096, 4096, 1, 1, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := fitsFreeBlocks(tt.free, tt.block, tt.minFree, tt.reserved, tt.candidate); got != tt.want {
				t.Fatalf("fitsFreeBlocks = %v; want %v", got, tt.want)
			}
		})
	}
}
