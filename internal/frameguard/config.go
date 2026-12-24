package frameguard

import (
	"fmt"
	"path/filepath"
)

const ServiceHeader = "x-message-frame-service"
const OwnerHeader = "x-message-frame-owner"

// RegisterFrameOwner sends this trailer only on a definitive rejection before
// attempting registration. An RPC status alone does not carry that evidence.
const RegistrationOutcomeTrailer = "x-message-frame-registration"
const RegistrationNotAttempted = "not-attempted"

type Config struct {
	Directory, Installation, Token string
}

func (c Config) Enabled() bool { return c.Directory != "" }

// The feature is off if all settings are absent. An incomplete explicit
// configuration is an error, never a request to revert to legacy sending.
func Load(value func(string, string) string, existingSecrets ...string) (Config, error) {
	c := Config{value("MESSAGE_FRAME_ROOT", ""), value("MESSAGE_FRAME_INSTALLATION_ID", ""), value("MESSAGE_FRAME_TOKEN", "")}
	if c == (Config{}) {
		return c, nil
	}
	if !filepath.IsAbs(c.Directory) || !CanonicalUUID(c.Installation) || !ValidServiceToken(c.Token) {
		return Config{}, fmt.Errorf("invalid guarded message transport configuration")
	}
	for _, secret := range existingSecrets {
		if c.Token == secret {
			return Config{}, fmt.Errorf("message frame token must be a dedicated credential")
		}
	}
	return c, nil
}
