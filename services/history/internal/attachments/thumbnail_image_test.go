package attachments

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
)

func TestThumbnailImageOrientation(t *testing.T) {
	original := image.NewRGBA(image.Rect(0, 0, 800, 400))
	for y := range 400 {
		for x := range 800 {
			c := color.RGBA{R: 200, A: 255}
			if x >= 400 {
				c.R, c.B = 0, 200
			}
			original.SetRGBA(x, y, c)
		}
	}
	var raw bytes.Buffer
	if err := jpeg.Encode(&raw, original, nil); err != nil {
		t.Fatal(err)
	}
	// A conventional EXIF IFD0 marker for orientation 6 (90° clockwise).
	marker := []byte{0xff, 0xe1, 0, 34, 'E', 'x', 'i', 'f', 0, 0,
		'I', 'I', 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0}
	input := append(append(append([]byte(nil), raw.Bytes()[:2]...), marker...), raw.Bytes()[2:]...)
	if orientation, baseline, compact := jpegThumbnailInfo(bytes.NewReader(input)); orientation != 6 || !baseline || !compact {
		t.Fatalf("ordinary 4:2:0 JPEG with EXIF classified as orientation=%d baseline=%v compact=%v", orientation, baseline, compact)
	}
	mime, thumbnail := encodeThumbnail(t.Context(), bytes.NewReader(input), int64(len(input)), "image/jpeg")
	if mime != "image/jpeg" || len(thumbnail) == 0 || len(thumbnail) > maxThumbnailBytes || bytes.Contains(thumbnail, []byte("Exif\x00\x00")) {
		t.Fatalf("incorrect normalized thumbnail: %s (%d B)", mime, len(thumbnail))
	}
	out, err := jpeg.Decode(bytes.NewReader(thumbnail))
	if err != nil || out.Bounds().Dx() != 256 || out.Bounds().Dy() != 512 {
		t.Fatalf("EXIF orientation did not rotate dimensions: %v / %v", out, err)
	}
	topRed, _, topBlue, _ := out.At(128, 128).RGBA()
	bottomRed, _, bottomBlue, _ := out.At(128, 384).RGBA()
	if topRed <= topBlue || bottomRed >= bottomBlue {
		t.Fatal("EXIF orientation did not rotate image pixels")
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if mime, data := encodeThumbnail(canceled, bytes.NewReader(input), int64(len(input)), "image/jpeg"); mime != "" || data != nil {
		t.Fatal("thumbnail returned after cancellation")
	}
}

func TestJPEGThumbnailPixelBudgets(t *testing.T) {
	for _, tc := range []struct {
		name              string
		baseline, compact bool
		want              int
	}{
		{"baseline 4:2:0 or gray", true, true, 13_000_000},
		{"other baseline sampling", true, false, 6_000_000},
		{"progressive 4:2:0 or gray", false, true, 4_000_000},
		{"other progressive sampling", false, false, 2_500_000},
	} {
		if got := jpegThumbnailMaxPixels(tc.baseline, tc.compact); got != tc.want {
			t.Errorf("%s input allows %d pixels; want %d", tc.name, got, tc.want)
		}
	}
}

func TestThumbnailJPEGBudgetFallback(t *testing.T) {
	const edge = maxThumbnailEdge
	img := image.NewRGBA(image.Rect(0, 0, edge, edge))
	encode := func(quality int) []byte {
		t.Helper()
		var out bytes.Buffer
		if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: quality}); err != nil {
			t.Fatal(err)
		}
		return out.Bytes()
	}

	var checkedQuality, checkedResize bool
	// Find deterministic fixtures on each side of the actual encoder's byte budget.
	for contrast := 8; contrast <= 124 && !checkedResize; contrast += 4 {
		state := uint32(314159265)
		for y := range edge {
			for x := range edge {
				state = 1664525*state + 1013904223
				value := uint8(128 + (int(state>>24)-128)*contrast/128)
				img.SetRGBA(x, y, color.RGBA{R: value, G: value, B: value, A: 255})
			}
		}
		high, low := encode(82), encode(72)
		resize := len(low) > maxThumbnailBytes
		if len(high) <= maxThumbnailBytes || (!resize && checkedQuality) {
			continue
		}

		var input bytes.Buffer
		if err := png.Encode(&input, img); err != nil {
			t.Fatal(err)
		}
		if input.Len() <= maxThumbnailBytes {
			t.Fatalf("fixture source is only %d bytes", input.Len())
		}
		mime, got := encodeThumbnail(t.Context(), bytes.NewReader(input.Bytes()), int64(input.Len()), "image/png")
		if mime != "image/jpeg" || len(got) == 0 || len(got) > maxThumbnailBytes {
			t.Fatalf("contrast %d: unexpected thumbnail %s (%d bytes)", contrast, mime, len(got))
		}
		if !resize {
			if !bytes.Equal(got, low) {
				t.Fatalf("contrast %d: expected JPEG quality 72 at %d px", contrast, edge)
			}
			checkedQuality = true
			continue
		}
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(got))
		if err != nil || cfg.Width >= edge || cfg.Height >= edge {
			t.Fatalf("expected a smaller thumbnail, got %+v: %v", cfg, err)
		}
		checkedResize = true
	}
	if !checkedQuality || !checkedResize {
		t.Fatalf("fixtures did not cover both fallback paths (quality=%t, resize=%t)", checkedQuality, checkedResize)
	}
}
