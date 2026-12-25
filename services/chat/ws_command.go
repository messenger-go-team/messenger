package main

import (
	"bytes"
	"encoding/json"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/messenger-go-team/messenger/pkg/messageattachments"
)

const (
	wsSendType      = "message.send"
	wsTypingType    = "typing"
	wsDeliveredType = "message.delivered"
	wsReadType      = "message.read"
)

var wsUUIDPattern = regexp.MustCompile(
	`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`,
)
var wsUTCTimestampPattern = regexp.MustCompile(
	`^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?([Zz]|\+00:00)$`,
)

var wsIntegerPattern = regexp.MustCompile(`^-?[0-9]+$`)

type wsCommand struct {
	kind             string
	id               string
	chatID           string
	clientMsgID      string
	messageID        string
	commandID        string
	body             string
	attachmentIDs    []string
	replyToMessageID string
	isTyping         bool
	seq              int64
}

func isWSReceiptType(kind string) bool {
	return kind == wsDeliveredType || kind == wsReadType
}

func validWSUUID(value string) bool {
	return value != "00000000-0000-0000-0000-000000000000" && wsUUIDPattern.MatchString(value)
}

func validWSClientID(value string) bool {
	return validWSUUID(value) && value[14] == '4' && strings.ContainsRune("89abAB", rune(value[19]))
}

func decodeWSObject(raw []byte) (fields map[string]json.RawMessage, duplicate bool) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	start, err := decoder.Token()
	if err != nil || start != json.Delim('{') {
		return nil, false
	}

	fields = make(map[string]json.RawMessage)
	for decoder.More() {
		token, err := decoder.Token()
		name, ok := token.(string)
		if err != nil || !ok {
			return nil, false
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, false
		}
		if _, exists := fields[name]; exists {
			duplicate = true
			// Keep the key present, but leave its value unavailable for correlation.
			fields[name] = nil
			continue
		}
		fields[name] = value
	}

	end, err := decoder.Token()
	if err != nil || end != json.Delim('}') {
		return nil, false
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, false
	}
	return fields, duplicate
}

func wsString(raw json.RawMessage) string {
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return ""
	}
	return value
}

func parseWSCommand(raw []byte) (wsCommand, string) { return parseWSCommandMode(raw, false) }

func parseWSCommandMode(raw []byte, guarded bool) (wsCommand, string) {
	fields, duplicate := decodeWSObject(raw)
	if fields == nil {
		return wsCommand{}, "invalid_json"
	}
	cmd := wsCommand{kind: wsString(fields["type"])}
	if id := wsString(fields["id"]); validWSUUID(id) {
		cmd.id = id
	}
	payload, payloadDuplicate := decodeWSObject(fields["payload"])
	if cmd.kind == wsSendType {
		if id := wsString(payload["client_msg_id"]); validWSClientID(id) {
			cmd.clientMsgID = strings.ToLower(id)
		}
	}
	if duplicate || len(fields) != 4 || cmd.kind == "" || cmd.id == "" ||
		!validWSTime(wsString(fields["ts"])) || payload == nil || payloadDuplicate {
		return cmd, "invalid_payload"
	}

	if cmd.kind == wsTypingType {
		cmd.chatID = strings.ToLower(wsString(payload["chat_id"]))
		flag := string(bytes.TrimSpace(payload["is_typing"]))
		if len(payload) != 2 || !validWSUUID(cmd.chatID) || (flag != "true" && flag != "false") {
			return cmd, "invalid_payload"
		}
		cmd.isTyping = flag == "true"
		return cmd, ""
	}

	if isWSReceiptType(cmd.kind) {
		cmd.chatID = strings.ToLower(wsString(payload["chat_id"]))
		seq := string(bytes.TrimSpace(payload["seq"]))
		if len(payload) != 2 || !validWSUUID(cmd.chatID) || !wsIntegerPattern.MatchString(seq) {
			return cmd, "invalid_payload"
		}
		value, err := strconv.ParseInt(seq, 10, 64)
		// Guarded receipts authorize membership in History before classifying
		// an integer. ParseInt's saturated values are still outside its range.
		if !guarded && (err != nil || value < 0 || value > wsMaxMessageSeq) {
			return cmd, "invalid_seq"
		}
		cmd.seq = value
		return cmd, ""
	}

	if guarded && isWSMutationType(cmd.kind) {
		return parseWSMutation(cmd, payload)
	}
	if cmd.kind != wsSendType {
		return cmd, "unsupported_type"
	}

	cmd.chatID = strings.ToLower(wsString(payload["chat_id"]))
	if !validWSUUID(cmd.chatID) || cmd.clientMsgID == "" || !parseWSSendFields(&cmd, payload) {
		return cmd, "invalid_payload"
	}
	return cmd, ""
}

func parseWSSendFields(cmd *wsCommand, payload map[string]json.RawMessage) bool {
	fields := 2 // chat_id and client_msg_id are required and already validated.
	if raw, present := payload["attachment_ids"]; present {
		fields++
		if err := json.Unmarshal(raw, &cmd.attachmentIDs); err != nil ||
			cmd.attachmentIDs == nil || len(cmd.attachmentIDs) > messageattachments.MaxCount {
			return false
		}
		seen := make(map[string]struct{}, len(cmd.attachmentIDs))
		for i, value := range cmd.attachmentIDs {
			id := strings.ToLower(value)
			if _, duplicate := seen[id]; duplicate || !validWSUUID(id) {
				return false
			}
			seen[id] = struct{}{}
			cmd.attachmentIDs[i] = id
		}
	}
	if raw, present := payload["reply_to_message_id"]; present {
		fields++
		cmd.replyToMessageID = strings.ToLower(wsString(raw))
		if !validWSUUID(cmd.replyToMessageID) {
			return false
		}
	}
	if raw, present := payload["body"]; present {
		fields++
		raw = bytes.TrimSpace(raw)
		if len(raw) == 0 || raw[0] != '"' || !validWSBodyEscapes(raw) {
			return false
		}
		cmd.body = wsString(raw)
	}
	return len(payload) == fields && (validWSBody(cmd.body) || (cmd.body == "" && len(cmd.attachmentIDs) > 0))
}

func validWSTime(value string) bool {
	if !wsUTCTimestampPattern.MatchString(value) {
		return false
	}
	_, err := time.Parse(time.RFC3339Nano, strings.ToUpper(value))
	return err == nil
}

func validWSBody(body string) bool {
	n := utf8.RuneCountInString(body)
	if n == 0 || n > 4096 || strings.IndexByte(body, 0) >= 0 {
		return false
	}
	for _, r := range body {
		if !unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

func validWSBodyEscapes(raw json.RawMessage) bool {
	for i := 1; i < len(raw)-1; i++ {
		if raw[i] != '\\' {
			continue
		}
		i++
		if raw[i] != 'u' {
			continue
		}
		code, err := strconv.ParseUint(string(raw[i+1:i+5]), 16, 16)
		if err != nil {
			return false
		}
		i += 4
		switch {
		case code >= 0xDC00 && code <= 0xDFFF:
			return false
		case code >= 0xD800 && code <= 0xDBFF:
			if i+6 >= len(raw)-1 || raw[i+1] != '\\' || raw[i+2] != 'u' {
				return false
			}
			low, err := strconv.ParseUint(string(raw[i+3:i+7]), 16, 16)
			if err != nil || low < 0xDC00 || low > 0xDFFF {
				return false
			}
			i += 6
		}
	}
	return true
}
