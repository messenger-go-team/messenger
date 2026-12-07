package auth

import (
	"bytes"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
)

const (
	MaxAvatarBytes  = 2 << 20
	maxAvatarSide   = 2048
	maxAvatarPixels = 1 << 20
)

const (
	AvatarJPEG = "image/jpeg"
	AvatarPNG  = "image/png"
)

// Avatar contains the canonical raster that Auth can safely serve as its
// declared media type. The original container, metadata and trailing data
// are never published.
type Avatar struct {
	ContentType string
	Content     []byte
}

func NormalizeAvatar(contentType string, raw []byte) (Avatar, error) {
	header, format, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || (contentType != AvatarJPEG || format != "jpeg") &&
		(contentType != AvatarPNG || format != "png") {
		return Avatar{}, invalidAvatar("Изображение должно быть корректным JPEG или PNG и соответствовать Content-Type.")
	}

	// Bound decoder allocation and work before decoding the full raster.
	if header.Width <= 0 || header.Height <= 0 ||
		header.Width > maxAvatarSide || header.Height > maxAvatarSide ||
		header.Width*header.Height > maxAvatarPixels {
		return Avatar{}, invalidAvatar("Сторона изображения должна быть не больше 2048 пикселей, а общее число пикселей - не больше 1048576.")
	}

	picture, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return Avatar{}, invalidAvatar("Не удалось прочитать изображение целиком.")
	}

	var encoded avatarBuffer
	if contentType == AvatarJPEG {
		err = jpeg.Encode(&encoded, picture, &jpeg.Options{Quality: 85})
	} else {
		encoder := png.Encoder{CompressionLevel: png.BestSpeed}
		err = encoder.Encode(&encoded, picture)
	}
	if errors.Is(err, errAvatarEncodingLimit) {
		return Avatar{}, invalidAvatar("Размер обработанного изображения превышает 2 МиБ.")
	}
	if err != nil {
		return Avatar{}, err
	}
	return Avatar{ContentType: contentType, Content: encoded.buffer.Bytes()}, nil
}

func invalidAvatar(reason string) error {
	return &ValidationError{Details: []FieldError{{Field: "body", Reason: reason}}}
}

var errAvatarEncodingLimit = errors.New("encoded avatar exceeds size limit")

var ErrAvatarNotFound = errors.New("user avatar not found")

type avatarBuffer struct{ buffer bytes.Buffer }

func (b *avatarBuffer) Write(content []byte) (int, error) {
	if len(content) > MaxAvatarBytes-b.buffer.Len() {
		return 0, errAvatarEncodingLimit
	}
	return b.buffer.Write(content)
}
