//go:build ignore

// Generate synthetic avatar fixtures for Messenger QA #212.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/draw"
	"image/gif"
	"image/jpeg"
	"image/png"
	"log"
	"os"
	"path/filepath"
)

func main() {
	if len(os.Args) != 2 {
		log.Fatal("usage: go run generate.go OUTPUT_DIR")
	}
	dir := os.Args[1]
	check(os.MkdirAll(dir, 0755))
	red := color.RGBA{R: 220, G: 35, B: 40, A: 255}
	blue := color.RGBA{R: 30, G: 65, B: 215, A: 255}
	picture := raster(96, 96, blue)
	small := asPNG(96, 96, red)
	var jpg, unsupported bytes.Buffer
	check(jpeg.Encode(&jpg, picture, &jpeg.Options{Quality: 90}))
	check(gif.Encode(&unsupported, picture, nil))
	files := []struct {
		name string
		data []byte
	}{
		{"avatar-red.png", small},
		{"avatar-blue.jpg", jpg.Bytes()},
		{"unsupported.gif", unsupported.Bytes()},
		{"bytes-2097152.png", padPNG(small, 2097152)},
		{"bytes-2097153.png", padPNG(small, 2097153)},
		{"side-2048.png", asPNG(2048, 128, red)},
		{"side-2049.png", asPNG(2049, 128, blue)},
		{"area-1048576.png", asPNG(1024, 1024, red)},
		{"area-1049600.png", asPNG(1025, 1024, blue)},
	}
	var sums bytes.Buffer
	for _, f := range files {
		save(dir, f.name, f.data)
		fmt.Fprintf(&sums, "%x  %s\n", sha256.Sum256(f.data), f.name)
		fmt.Printf("%s: %d bytes\n", f.name, len(f.data))
	}
	save(dir, "SHA256SUMS", sums.Bytes())
}

func raster(w, h int, ink color.Color) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(img, img.Bounds(), image.NewUniform(ink), image.Point{}, draw.Src)
	return img
}

func asPNG(w, h int, ink color.Color) []byte {
	var buf bytes.Buffer
	check(png.Encode(&buf, raster(w, h, ink)))
	return buf.Bytes()
}

// Insert a valid ancillary PNG chunk before IEND, so the file is a real PNG
// with exact size but does not expand the decoded pixel dimensions.
func padPNG(src []byte, target int) []byte {
	const chunkOverhead = 12
	end := len(src) - chunkOverhead
	size := target - len(src) - chunkOverhead
	data := append([]byte("Comment\x00"), bytes.Repeat([]byte{'x'}, size-len("Comment\x00"))...)
	tagged := append([]byte("tEXt"), data...)
	out := make([]byte, 0, target)
	out = append(out, src[:end]...)
	out = binary.BigEndian.AppendUint32(out, uint32(len(data)))
	out = append(out, tagged...)
	out = binary.BigEndian.AppendUint32(out, crc32.ChecksumIEEE(tagged))
	out = append(out, src[end:]...)
	if len(out) != target {
		log.Fatal("invalid fixture size")
	}
	_, err := png.Decode(bytes.NewReader(out))
	check(err)
	return out
}

func save(dir, name string, data []byte) {
	path := filepath.Join(dir, name)
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
	if os.IsExist(err) {
		old, readErr := os.ReadFile(path)
		check(readErr)
		if !bytes.Equal(old, data) {
			log.Fatalf("refusing to overwrite %s", path)
		}
		return
	}
	check(err)
	_, err = f.Write(data)
	check(err)
	check(f.Close())
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
