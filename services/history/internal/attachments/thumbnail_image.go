package attachments

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"io"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp" // Register the WebP decoder.
)

const (
	maxThumbnailSourceBytes = 10 << 20
	maxThumbnailBytes       = 48 << 10
	maxThumbnailEdge        = 512
	maxSourceEdge           = 8192
)

var errThumbnailSize = errors.New("thumbnail exceeds output budget")

type boundedThumbnailBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (w *boundedThumbnailBuffer) Write(p []byte) (int, error) {
	if len(p) > w.limit-w.buf.Len() {
		return 0, errThumbnailSize
	}
	return w.buf.Write(p)
}

type thumbnailReader struct {
	ctx context.Context
	r   io.Reader
}

func (r thumbnailReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(b)
}

func thumbnailFormat(kind string) string {
	switch kind {
	case "image/jpeg":
		return "jpeg"
	case "image/png":
		return "png"
	case "image/webp":
		return "webp"
	default:
		return ""
	}
}

// encodeThumbnail checks dimensions before decoding. The decoder sees only
// the existing original bytes; pixels are re-encoded without input metadata.
func encodeThumbnail(ctx context.Context, source io.ReaderAt, size int64, kind string) (string, []byte) {
	format := thumbnailFormat(kind)
	if format == "" || size < 2 || size > maxThumbnailSourceBytes {
		return "", nil
	}
	newReader := func() io.Reader {
		return thumbnailReader{ctx: ctx, r: io.NewSectionReader(source, 0, size)}
	}
	cfg, actual, err := image.DecodeConfig(newReader())
	if err != nil || actual != format || cfg.Width < 1 || cfg.Height < 1 ||
		cfg.Width > maxSourceEdge || cfg.Height > maxSourceEdge {
		return "", nil
	}
	// PNG can use up to 8 bytes per pixel; WebP can have an alpha plane.
	maxPixels := 6_000_000
	orientation := 1
	if format == "jpeg" {
		var baseline, compact bool
		orientation, baseline, compact = jpegThumbnailInfo(newReader())
		maxPixels = jpegThumbnailMaxPixels(baseline, compact)
	}
	if cfg.Width*cfg.Height > maxPixels || ctx.Err() != nil {
		return "", nil
	}
	original, actual, err := image.Decode(newReader())
	if err != nil || actual != format || ctx.Err() != nil ||
		original.Bounds().Dx() != cfg.Width || original.Bounds().Dy() != cfg.Height {
		return "", nil
	}
	// The derivative must save bytes, not just fit the absolute ceiling.
	// Prefer a larger image at moderate JPEG quality before reducing its dimensions.
	limit := min(maxThumbnailBytes, int(size)-1)
	var previous image.Point
	for _, edge := range []int{maxThumbnailEdge, 416, 320, 256, 192, 128, 96} {
		width, height := cfg.Width, cfg.Height
		if longest := max(width, height); longest > edge {
			width, height = max(1, width*edge/longest), max(1, height*edge/longest)
		}
		dimensions := image.Pt(width, height)
		if dimensions == previous {
			continue
		}
		previous = dimensions
		resized := image.NewRGBA(image.Rectangle{Max: dimensions})
		draw.ApproxBiLinear.Scale(resized, resized.Bounds(), original, original.Bounds(), draw.Src, nil)
		rotated := orientThumbnail(resized, orientation)
		if ctx.Err() != nil {
			return "", nil
		}
		out := boundedThumbnailBuffer{limit: limit}
		media := "image/jpeg"
		if rotated.Opaque() {
			err = jpeg.Encode(&out, rotated, &jpeg.Options{Quality: 82})
			if errors.Is(err, errThumbnailSize) && ctx.Err() == nil {
				out.buf.Reset()
				err = jpeg.Encode(&out, rotated, &jpeg.Options{Quality: 72})
			}
		} else {
			media = "image/png"
			err = png.Encode(&out, rotated)
		}
		if err == nil && ctx.Err() == nil {
			return media, out.buf.Bytes()
		}
		if ctx.Err() != nil || !errors.Is(err, errThumbnailSize) {
			return "", nil
		}
	}
	return "", nil
}

// A baseline 4:2:0 or grayscale picture from a common 12 MP mobile camera
// fits even if the decoder later converts pixels. Other sampling and CMYK
// can require larger buffers; progressive JPEG also retains coefficients.
func jpegThumbnailMaxPixels(baseline, compact bool) int {
	switch {
	case baseline && compact:
		return 13_000_000
	case baseline:
		return 6_000_000
	case compact:
		return 4_000_000
	default:
		return 2_500_000
	}
}

// jpegThumbnailInfo reads only JPEG marker segments, up to 256 KiB. Use SOF
// sampling factors rather than the early DecodeConfig color model: later
// APP markers may change conversion without changing the decoded plane sizes.
// Orientation defaults to identity if standard EXIF IFD0 data is unavailable.
func jpegThumbnailInfo(src io.Reader) (orientation int, baseline, compact bool) {
	orientation = 1
	r := bufio.NewReader(io.LimitReader(src, 256<<10))
	var marker [2]byte
	if _, err := io.ReadFull(r, marker[:]); err != nil || marker != [2]byte{0xff, 0xd8} {
		return
	}
	for {
		if b, err := r.ReadByte(); err != nil || b != 0xff {
			return
		}
		code, err := r.ReadByte()
		for code == 0xff && err == nil {
			code, err = r.ReadByte()
		}
		if err != nil || code == 0xda || code == 0xd9 {
			return
		}
		if _, err := io.ReadFull(r, marker[:]); err != nil {
			return
		}
		n := int(binary.BigEndian.Uint16(marker[:])) - 2
		if n < 0 {
			return
		}
		switch code {
		case 0xc0, 0xc1, 0xc2:
			var frame [18]byte
			if n < 6 || n > len(frame) {
				return
			}
			if _, err := io.ReadFull(r, frame[:n]); err != nil {
				return
			}
			baseline = code == 0xc0
			compact = (n == 9 && frame[5] == 1) ||
				(n == 15 && frame[5] == 3 && frame[7] == 0x22 && frame[10] == 0x11 && frame[13] == 0x11)
			continue
		case 0xe1:
			segment := make([]byte, n)
			if _, err := io.ReadFull(r, segment); err != nil {
				return
			}
			if bytes.HasPrefix(segment, []byte("Exif\x00\x00")) {
				orientation = exifOrientation(segment[6:])
			}
			continue
		}
		if _, err := io.CopyN(io.Discard, r, int64(n)); err != nil {
			return
		}
	}
}

func exifOrientation(data []byte) int {
	if len(data) < 8 {
		return 1
	}
	var order binary.ByteOrder
	switch string(data[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return 1
	}
	offset := order.Uint32(data[4:])
	if order.Uint16(data[2:]) != 42 || offset < 8 || uint64(offset)+2 > uint64(len(data)) {
		return 1
	}
	ifd := data[offset:]
	count := int(order.Uint16(ifd))
	for entry := ifd[2:]; len(entry) >= 12 && count > 0; entry, count = entry[12:], count-1 {
		if order.Uint16(entry) == 0x0112 && order.Uint16(entry[2:]) == 3 && order.Uint32(entry[4:]) == 1 {
			if value := int(order.Uint16(entry[8:])); value >= 1 && value <= 8 {
				return value
			}
		}
	}
	return 1
}

func orientThumbnail(in *image.RGBA, orientation int) *image.RGBA {
	if orientation == 1 {
		return in
	}
	w, h := in.Bounds().Dx(), in.Bounds().Dy()
	bounds := in.Bounds()
	if orientation >= 5 {
		bounds = image.Rect(0, 0, h, w)
	}
	out := image.NewRGBA(bounds)
	for y := range h {
		for x := range w {
			dx, dy := x, y
			switch orientation {
			case 2:
				dx = w - 1 - x
			case 3:
				dx, dy = w-1-x, h-1-y
			case 4:
				dy = h - 1 - y
			case 5:
				dx, dy = y, x
			case 6:
				dx, dy = h-1-y, x
			case 7:
				dx, dy = h-1-y, w-1-x
			case 8:
				dx, dy = y, w-1-x
			}
			out.SetRGBA(dx, dy, in.RGBAAt(x, y))
		}
	}
	return out
}
