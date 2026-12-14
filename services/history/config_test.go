package main

import (
	"strings"
	"testing"
)

func TestHistoryConfig(t *testing.T) {
	base := map[string]string{"JWT_SECRET": testSecret, "AUTH_INTERNAL_TOKEN": serviceSecret, "HISTORY_DATABASE_URL": "postgres://localhost/test"}
	load := func(values map[string]string) (config, error) {
		return loadConfig(func(k string) (string, bool) { v, ok := values[k]; return v, ok })
	}
	c, err := load(base)
	if err != nil || c.ServiceName != "history" || c.GRPCAddr != ":9090" {
		t.Fatal(c.ServiceName, err)
	}
	if c.AttachmentDir != "/var/lib/messenger/attachments" || c.AttachmentQuota != 1073741824 || c.AttachmentMinFree != 104857600 ||
		c.AttachmentLimits.MaxFilesPerMessage != 3 || c.AttachmentLimits.MaxMessageBytes != 30<<20 {
		t.Fatalf("unexpected attachment defaults: %+v", c)
	}
	for k, values := range map[string][]string{"AUTH_INTERNAL_TOKEN": {"", testSecret, "short", strings.Repeat("a", 32) + " "}, "AUTH_BASE_URL": {"http://user:password@auth:8080", "file:///auth", "http://auth/path", "http://auth?secret=value"}, "GRPC_ADDR": {"bad", ":65536"}, "SHUTDOWN_TIMEOUT": {"0s"}, "HISTORY_DATABASE_URL": {""}, "HISTORY_ATTACHMENTS_DIR": {"", "  "}, "HISTORY_ATTACHMENTS_QUOTA_BYTES": {"0", "-1", "x", "9223372036854775808"}, "HISTORY_ATTACHMENTS_MIN_FREE_BYTES": {"-1", "x"}, "HISTORY_ATTACHMENTS_MAX_FILES_PER_MESSAGE": {"0", "10", "x"}, "HISTORY_ATTACHMENTS_MAX_MESSAGE_BYTES": {"0", "9007199254740992", "x"}} {
		for _, v := range values {
			cfg := map[string]string{}
			for key, value := range base {
				cfg[key] = value
			}
			cfg[k] = v
			if _, err = load(cfg); err == nil {
				t.Errorf("accepted invalid %s", k)
			} else if strings.Contains(err.Error(), "password") {
				t.Error("config error leaked credentials")
			}
		}
	}
}
